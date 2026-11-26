//! 扩展点表生成的 TS 与仓库里的一致。改了表之后用
//! `UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-ext` 重新写出：
//!
//! - 公开部分：packages/plugin-host-api/src/generated.ts（`@ftai/plugin-sdk/host` 的类型与运行时路由用的元数据）；
//! - 内部部分：packages/plugin-sdk-internal/src/host/generated.ts（只给一方插件，类型引用公开部分）。
//!
//! 没有另包一层的服务与扩展点（`wrapped` 之外的）还生成插件直接用的接口与 cordis 的类型扩充，核心新增的服务与扩展点
//! 不用改 SDK 就出现在插件的 `ctx` 上。

use std::path::PathBuf;

use ftai_ext::{
    Declaration, Kind, MethodKind, MethodMeta, PointMeta, ServiceMeta, declarations, services,
    table, ts_config,
};

const HEADER: &str = "// 由 apps/rust-host/crates/ext 的扩展点表生成，不要手改：改表之后运行\n// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-ext\n";

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}

/// 一个生成文件：公开部分或内部部分。
struct Part<'a> {
    internal: bool,
    points: Vec<&'a PointMeta>,
    services: Vec<&'a ServiceMeta>,
    declarations: Vec<Declaration>,
    /// 内部部分引用的公开类型（取生成的原样类型，不是 SDK 另包一层后同名的句柄类型）。
    public_types: Vec<String>,
}

impl Part<'_> {
    /// 类型名：内部部分加 `Internal` 前缀，与公开部分区分。
    fn name(&self, base: &str) -> String {
        if self.internal {
            format!("Internal{base}")
        } else {
            base.to_owned()
        }
    }

    fn constant(&self, base: &str) -> String {
        if self.internal {
            format!("INTERNAL_{base}")
        } else {
            base.to_owned()
        }
    }
}

/// 多行说明写成 JSDoc；没有说明时不写。
fn doc(out: &mut String, indent: &str, text: &str) {
    if text.is_empty() {
        return;
    }
    let lines: Vec<&str> = text.lines().map(str::trim).collect();
    if lines.len() == 1 {
        out.push_str(&format!("{indent}/** {} */\n", lines[0]));
        return;
    }
    out.push_str(&format!("{indent}/**\n"));
    for line in lines {
        out.push_str(&format!("{indent} * {line}\n"));
    }
    out.push_str(&format!("{indent} */\n"));
}

/// `()` 在 TS 里是 null；作为结论写成 void。
fn output(ty: &str) -> &str {
    if ty == "null" { "void" } else { ty }
}

fn kind(point: &PointMeta) -> &'static str {
    match point.kind {
        Kind::Waterfall => "waterfall",
        Kind::Wait => "wait",
        Kind::Observe => "observe",
        Kind::Stream => "stream",
    }
}

fn method_kind(method: &MethodMeta) -> &'static str {
    match method.kind {
        MethodKind::Call => "call",
        MethodKind::Register => "register",
        MethodKind::Stream => "stream",
    }
}

/// 插件直接用的接口名：服务名首字母大写加 `Api`。
fn api_name(service: &ServiceMeta) -> String {
    let mut chars = service.name.chars();
    let first: String = chars
        .next()
        .into_iter()
        .flat_map(char::to_uppercase)
        .collect();
    format!("{first}{}Api", chars.as_str())
}

fn args(method: &MethodMeta) -> Vec<String> {
    method
        .args
        .iter()
        .map(|(name, ty)| format!("{name}: {ty}"))
        .collect()
}

fn render(part: &Part<'_>) -> String {
    let plain_services: Vec<&ServiceMeta> = part
        .services
        .iter()
        .copied()
        .filter(|service| !service.wrapped)
        .collect();
    let plain_points: Vec<&PointMeta> = part
        .points
        .iter()
        .copied()
        .filter(|point| !point.wrapped)
        .collect();
    let augments = !plain_services.is_empty() || !plain_points.is_empty();

    let mut out = String::from(HEADER);
    out.push('\n');
    // 扩充 cordis 的类型时文件里要引用到它，否则 tsc 报找不到要扩充的模块
    if augments {
        out.push_str("import type {} from 'cordis'\n");
    }
    if part.internal && !part.public_types.is_empty() {
        out.push_str(&format!(
            "import type {{ {} }} from '@ftai/plugin-host-api/generated'\n\n",
            part.public_types.join(", ")
        ));
    }
    for decl in &part.declarations {
        out.push_str("export ");
        out.push_str(decl.text.trim_end());
        out.push_str("\n\n");
    }

    let points = part.name("HostPoints");
    out.push_str(&format!(
        "/** 宿主的扩展点：名字 → 交互方式、载荷与结论。 */\nexport interface {points} {{\n"
    ));
    for point in &part.points {
        doc(&mut out, "  ", point.doc);
        out.push_str(&format!(
            "  '{}': {{ kind: '{}'; input: {}; output: {} }}\n",
            point.name,
            kind(point),
            point.input,
            output(&point.output)
        ));
    }
    out.push_str(&format!(
        "}}\n\n/** 扩展点名 → 交互方式与 SDK 是否另包一层，运行时按它把监听转发给宿主。 */\nexport const {} = {{\n",
        part.constant("HOST_POINTS")
    ));
    for point in &part.points {
        out.push_str(&format!(
            "  '{}': {{ kind: '{}', wrapped: {} }},\n",
            point.name,
            kind(point),
            point.wrapped
        ));
    }
    out.push_str(&format!(
        "}} as const satisfies {{ [Point in keyof {points}]: {{ kind: {points}[Point]['kind']; wrapped: boolean }} }}\n\n"
    ));

    let services = part.name("HostServices");
    out.push_str(&format!(
        "/** 宿主的服务：服务名 → 方法名 → 交互方式、按位置的参数、结论与回调。 */\nexport interface {services} {{\n"
    ));
    for service in &part.services {
        doc(&mut out, "  ", service.doc);
        out.push_str(&format!("  '{}': {{\n", service.name));
        for method in &service.methods {
            let callback = method
                .callback
                .as_ref()
                .map(|(input, out)| {
                    format!("; callback: {{ input: {input}; output: {} }}", output(out))
                })
                .unwrap_or_default();
            doc(&mut out, "    ", method.doc);
            out.push_str(&format!(
                "    '{}': {{ kind: '{}'; args: [{}]; output: {}{callback} }}\n",
                method.name,
                method_kind(method),
                args(method).join(", "),
                output(&method.output)
            ));
        }
        out.push_str("  }\n");
    }
    out.push_str(&format!(
        "}}\n\n/** 服务名 → SDK 是否另包一层、各方法的交互方式；运行时据此建代理与路由。 */\nexport const {} = {{\n",
        part.constant("HOST_SERVICES")
    ));
    for service in &part.services {
        let methods: Vec<String> = service
            .methods
            .iter()
            .map(|method| format!("'{}': '{}'", method.name, method_kind(method)))
            .collect();
        out.push_str(&format!(
            "  '{}': {{ wrapped: {}, methods: {{ {} }} }},\n",
            service.name,
            service.wrapped,
            methods.join(", ")
        ));
    }
    out.push_str(&format!(
        "}} as const satisfies {{\n  [Service in keyof {services}]: {{\n    wrapped: boolean\n    methods: {{ [Method in keyof {services}[Service]]: {services}[Service][Method] extends {{ kind: infer Kind }} ? Kind : never }}\n  }}\n}}\n"
    ));

    // 没有另包一层的部分：插件直接用的接口与 cordis 的类型扩充
    for service in &plain_services {
        out.push('\n');
        doc(&mut out, "", service.doc);
        out.push_str(&format!("export interface {} {{\n", api_name(service)));
        for method in &service.methods {
            let mut args = args(method);
            // 最后一个参数可以是取消信号（同注册的回调：运行时按类型认出它，不发给宿主）
            let result = match method.kind {
                MethodKind::Call => {
                    args.push("signal?: AbortSignal".to_owned());
                    format!("Promise<{}>", output(&method.output))
                }
                MethodKind::Register => "() => void".to_owned(),
                MethodKind::Stream => {
                    args.push("signal?: AbortSignal".to_owned());
                    format!("AsyncIterable<{}>", output(&method.output))
                }
            };
            if let Some((input, out)) = &method.callback {
                let out = output(out);
                args.push(format!(
                    "callback: (input: {input}) => {out} | Promise<{out}>"
                ));
            }
            doc(&mut out, "  ", method.doc);
            out.push_str(&format!(
                "  {}({}): {result}\n",
                method.name,
                args.join(", ")
            ));
        }
        out.push_str("}\n");
    }
    if augments {
        out.push_str("\ndeclare module 'cordis' {\n");
        if !plain_services.is_empty() {
            out.push_str("  interface Context {\n");
            for service in &plain_services {
                doc(&mut out, "    ", service.doc);
                out.push_str(&format!("    {}: {}\n", service.name, api_name(service)));
            }
            out.push_str("  }\n");
        }
        if !plain_points.is_empty() {
            out.push_str("  interface Events {\n");
            for point in &plain_points {
                let input = &point.input;
                let out_ty = output(&point.output);
                let signature = match point.kind {
                    Kind::Waterfall => format!(
                        "(input: {input}, next: () => Promise<{out_ty}>): {out_ty} | Promise<{out_ty}>"
                    ),
                    Kind::Wait => format!("(input: {input}): void | Promise<void>"),
                    Kind::Observe => format!("(input: {input}): void"),
                    Kind::Stream => format!(
                        "(input: {input}, next: () => AsyncIterable<{out_ty}>): AsyncIterable<{out_ty}>"
                    ),
                };
                doc(&mut out, "    ", point.doc);
                out.push_str(&format!("    '{}'{signature}\n", point.name));
            }
            out.push_str("  }\n");
        }
        out.push_str("}\n");
    }
    out
}

fn parts<'a>(points: &'a [PointMeta], services: &'a [ServiceMeta]) -> [Part<'a>; 2] {
    let cfg = ts_config();
    let public = declarations(&cfg, false);
    let public_types = public.iter().map(|decl| decl.name.clone()).collect();
    [
        Part {
            internal: false,
            points: points.iter().filter(|point| !point.internal).collect(),
            services: services
                .iter()
                .filter(|service| !service.internal)
                .collect(),
            declarations: public,
            public_types: Vec::new(),
        },
        Part {
            internal: true,
            points: points.iter().filter(|point| point.internal).collect(),
            services: services.iter().filter(|service| service.internal).collect(),
            declarations: declarations(&cfg, true),
            public_types,
        },
    ]
}

fn target(internal: bool) -> PathBuf {
    repo().join(if internal {
        "packages/plugin-sdk-internal/src/host/generated.ts"
    } else {
        "packages/plugin-host-api/src/generated.ts"
    })
}

#[test]
fn generated_typescript_is_current() {
    let cfg = ts_config();
    let (points, services) = (table(&cfg), services(&cfg));
    for part in parts(&points, &services) {
        let rendered = render(&part);
        let path = target(part.internal);
        if std::env::var_os("UPDATE_GENERATED").is_some() {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, &rendered).unwrap();
            continue;
        }
        let current = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            current == rendered,
            "{} is out of date; rerun with UPDATE_GENERATED=1",
            path.display()
        );
    }
}

#[test]
fn table_has_unique_names() {
    let points = table(&ts_config());
    let mut names: Vec<_> = points.iter().map(|point| point.name).collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), points.len());

    let services = services(&ts_config());
    let mut names: Vec<_> = services.iter().map(|service| service.name).collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), services.len());
    for service in &services {
        let mut methods: Vec<_> = service.methods.iter().map(|method| method.name).collect();
        methods.sort_unstable();
        methods.dedup();
        assert_eq!(methods.len(), service.methods.len(), "{}", service.name);
    }
}

/// 现在表里的服务与扩展点都由 SDK 另包一层，自动生成的接口与类型扩充还没有真实的使用者：用一份假的表生成，
/// 交给 tsc 核对生成的 TS 能编译、插件按生成的签名调用时类型正确。找不到 node 或仓库里的 tsc 时跳过。
#[test]
fn plain_entries_compile_as_typescript() {
    let tsc = repo().join("node_modules/typescript/bin/tsc");
    let node = std::process::Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success());
    if !node || !tsc.is_file() {
        eprintln!("skipping: node or {} is missing", tsc.display());
        return;
    }
    let points = [
        PointMeta {
            name: "demo/check",
            kind: Kind::Waterfall,
            doc: "改判。",
            input: "DemoInput".to_owned(),
            output: "number".to_owned(),
            internal: false,
            wrapped: false,
        },
        PointMeta {
            name: "demo/seen",
            kind: Kind::Observe,
            doc: "",
            input: "DemoInput".to_owned(),
            output: "null".to_owned(),
            internal: false,
            wrapped: false,
        },
    ];
    let services = [ServiceMeta {
        name: "demoService",
        key: "pluginApi/demoService",
        doc: "演示。\n第二行。",
        internal: false,
        wrapped: false,
        methods: vec![
            MethodMeta {
                name: "get",
                kind: MethodKind::Call,
                doc: "取值。",
                args: vec![("key".to_owned(), "string".to_owned())],
                output: "number".to_owned(),
                callback: None,
            },
            MethodMeta {
                name: "watch",
                kind: MethodKind::Register,
                doc: "",
                args: vec![("topic".to_owned(), "string".to_owned())],
                output: "void".to_owned(),
                callback: Some(("DemoInput".to_owned(), "null".to_owned())),
            },
            MethodMeta {
                name: "follow",
                kind: MethodKind::Stream,
                doc: "逐条给出。",
                args: vec![("topic".to_owned(), "string".to_owned())],
                output: "DemoInput".to_owned(),
                callback: None,
            },
        ],
    }];
    let part = Part {
        internal: false,
        points: points.iter().collect(),
        services: services.iter().collect(),
        declarations: vec![Declaration {
            name: "DemoInput".to_owned(),
            text: "type DemoInput = { value: number, };".to_owned(),
            docs: None,
        }],
        public_types: Vec::new(),
    };
    let dir = tempfile::tempdir().unwrap();
    let write = |path: &str, text: &str| {
        let path = dir.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    write("generated.ts", &render(&part));
    write(
        "node_modules/cordis/package.json",
        r#"{ "name": "cordis", "types": "index.d.ts" }"#,
    );
    write(
        "node_modules/cordis/index.d.ts",
        "export interface Context { on<K extends keyof Events>(name: K, listener: Events[K]): () => void }\nexport interface Events {}\n",
    );
    write(
        "usage.ts",
        r#"import type { Context } from 'cordis'
import './generated.ts'

export function use(ctx: Context): void {
  const value: Promise<number> = ctx.demoService.get('a')
  void ctx.demoService.get('a', new AbortController().signal)
  const dispose: () => void = ctx.demoService.watch('t', (input) => { void input.value })
  const follow: AsyncIterable<{ value: number }> = ctx.demoService.follow('t', new AbortController().signal)
  void ctx.demoService.follow('t')
  void follow
  ctx.on('demo/check', async (input, next) => (await next()) + input.value)
  ctx.on('demo/seen', (input) => { void input.value })
  void value
  dispose()
}
"#,
    );
    let output = std::process::Command::new("node")
        .arg(&tsc)
        .args([
            "--noEmit",
            "--strict",
            "--target",
            "ES2024",
            "--module",
            "NodeNext",
            "--moduleResolution",
            "NodeNext",
            "--allowImportingTsExtensions",
            "usage.ts",
        ])
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "tsc failed:\n{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
