//! 宿主服务：TS 插件经 `ctx.<服务名>` 调用的宿主接口（architecture.md「能力对等与跨进程扩展点」里的声明式注册、会话状态与工具执行）。
//! 与扩展点一样只在表里定义一次（lib.rs 的 `services!` 一处），由它生成：
//!
//! - 每个服务一个 trait 与它的服务键：提供方（核心插件）实现 trait，以这个键提供；
//! - [`dispatch`](crate::dispatch)：按服务名与方法名把插件进程的调用交给提供方；
//! - [`services`](crate::services)：每个服务的名字、方法、参数与结论的 TS 类型，TS SDK 的类型与运行时的路由由它生成。
//!
//! 服务键另起名字（`pluginApi/<服务名>`）：核心插件之间用的服务（如 `tools` 的 `ToolRegistry`）与给 TS 插件的接口形状不同，
//! 后者由提供方另外实现（如工具的执行要经回调回到插件进程）。服务键缺席时，插件进程里的同名服务随之撤销，依赖它的插件停用。
//!
//! 三种方法：
//!
//! - `call`：请求/应答，异步；
//! - `stream`：插件发起的流式调用，宿主逐条给出结果，送完后答复这次请求；插件提前结束或中止时宿主丢掉这个流
//!   （如插件直接调用模型），与注册回调的流式调用方向相反；
//! - `register`：声明式注册，按到达顺序就地生效（钩子里做的注册一定先于钩子的答复），挂在一个作用域上，插件撤销这项注册、
//!   停用或插件进程退出时随之撤销；可以带一个回调，宿主经它回到插件进程（如工具的执行），回调可以一次答复，也可以流式
//!   给出多条（如插件 remote 的流式方法）。宿主不再等回调（调用方取消）时，插件那边的处理收到取消信号。

use std::sync::Arc;

use ftai_framework::Context;
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

/// 调用方：发起调用的 TS 插件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    /// 插件名；经 agent 的作用域（`agent.ctx`）注册时不归属任何插件，为 None。
    pub plugin: Option<String>,
    /// 一方插件：只有它能调用标为内部的服务。
    pub first_party: bool,
    /// 发起调用的外部应用：`ftai app --profile <名>` 起的应用进程里是这个 profile 名，用户的插件进程里为 None。
    /// 应用建的、分叉出的会话据此记下来源（Agent 核心的 `catalog::APP_RECORD`）。
    pub app: Option<String>,
    /// 插件声明的能力（[`crate::Capabilities`]）：契约早于 2.3.0 的插件与不归属插件的调用是全部能力。
    pub capabilities: crate::Capabilities,
    /// 发起调用的插件进程，每起一个换一个编号；宿主自己是 0。插件拿着的 agent 与会话按它记，进程没了只放开它自己拿着的。
    pub process: u64,
}

impl Caller {
    /// 宿主自己（核心插件）发起的调用：不归属任何插件，按一方、全部能力处理，同经 agent 作用域注册的调用。
    pub fn host() -> Caller {
        Caller {
            plugin: None,
            first_party: true,
            app: None,
            capabilities: crate::Capabilities::ALL,
            process: 0,
        }
    }
}

/// 插件为一项注册留下的回调：宿主经它请求插件进程，一次答复。丢掉返回的 future 即取消。
pub type Callback = Arc<dyn Fn(Value) -> BoxFuture<'static, anyhow::Result<Value>> + Send + Sync>;

/// 同一个回调的流式调用：插件逐条给出结果，正常结束时流结束，出错时最后一条是错误。丢掉流即取消。
pub type StreamCallback =
    Arc<dyn Fn(Value) -> BoxStream<'static, anyhow::Result<Value>> + Send + Sync>;

/// 一项声明式注册。
pub struct Registration {
    /// 注册挂在这个作用域上。
    pub scope: Context,
    pub caller: Caller,
    /// 方法声明了回调时，插件进程里对应的处理函数。
    pub callback: Callback,
    /// 同一个处理函数的流式调用。
    pub stream: StreamCallback,
    /// 同一个处理函数的流式调用，按批拉取（有背压）：调用方取得慢时插件那边也停下。超时或插件进程不在时流以错误结束。
    pub pull: StreamCallback,
}

/// 一次调用的上下文。
pub struct Invocation<'a> {
    pub caller: Caller,
    /// 为声明式注册建作用域与回调；只有 `register` 方法调用它，注册失败时由调用方撤销。
    pub register: &'a dyn Fn() -> Registration,
}

/// 服务调用失败：稳定的错误码与说明，可以带 `details`（错误码的参数，插件按错误码分支时读）。提供方返回的 `anyhow::Error`
/// 里是它时原样带出，否则按 `failed`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
    pub details: Option<Value>,
}

impl ApiError {
    pub fn new(code: &'static str, message: impl Into<String>) -> ApiError {
        ApiError {
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: Value) -> ApiError {
        self.details = Some(details);
        self
    }

    pub(crate) fn from_anyhow(error: anyhow::Error) -> ApiError {
        match error.downcast::<ApiError>() {
            Ok(error) => error,
            Err(error) => ApiError::new("failed", format!("{error:#}")),
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ApiError {}

/// 调用怎么完成。
pub enum Dispatched {
    /// 已就地完成：声明式注册与参数错误。
    Now(Result<Value, ApiError>),
    /// 要等待。
    Later(BoxFuture<'static, Result<Value, ApiError>>),
    /// `stream` 方法：逐条的结果，出错时最后一条是错误。丢掉流即取消。
    Stream(BoxStream<'static, Result<Value, ApiError>>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MethodKind {
    Call,
    Register,
    Stream,
}

/// 服务的一个方法。类型都是 TS 类型名。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MethodMeta {
    /// 插件调用的方法名（驼峰）。
    pub name: &'static str,
    pub kind: MethodKind,
    pub doc: &'static str,
    /// 参数名（驼峰）与类型，按位置传。
    pub args: Vec<(String, String)>,
    /// `call` 的结论、`stream` 每一条的类型；`register` 没有（`void`）。
    pub output: String,
    /// `register` 的回调：载荷与结论。
    pub callback: Option<(String, String)>,
}

/// 表里的一个服务。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ServiceMeta {
    /// 插件用的服务名：`ctx.<name>`，并写进 `inject`。
    pub name: &'static str,
    /// 提供方用的服务键名。
    pub key: &'static str,
    pub doc: &'static str,
    /// 只给一方插件（内部 SDK）。
    pub internal: bool,
    /// SDK 以 0.12 的写法另包了一层（如 `tools.register` 收工具定义、执行留在插件进程里）：生成的接口只给运行时用，
    /// 不直接作为 `ctx.<name>` 的类型。
    pub wrapped: bool,
    pub methods: Vec<MethodMeta>,
}

/// 按位置传的参数解成元组；没有参数时插件传空数组。
pub(crate) fn decode<T: DeserializeOwned>(args: Value) -> Result<T, ApiError> {
    let args = match args {
        Value::Array(items) if items.is_empty() => Value::Null,
        args => args,
    };
    serde_json::from_value(args).map_err(|error| ApiError::new("invalid_params", error.to_string()))
}

pub(crate) fn encode<T: Serialize>(value: T) -> Result<Value, ApiError> {
    serde_json::to_value(value).map_err(|error| ApiError::new("failed", error.to_string()))
}

/// `snake_case` 的参数名转成 TS 的驼峰。
pub(crate) fn camel(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut upper = false;
    for ch in name.chars() {
        if ch == '_' {
            upper = true;
        } else if upper {
            out.extend(ch.to_uppercase());
            upper = false;
        } else {
            out.push(ch);
        }
    }
    out
}

/// 定义服务：
///
/// ```text
/// /// 说明
/// "服务名" => Trait as 服务键, internal, wrapped {   // 两个标记都可选
///     /// 说明
///     call "方法名" fn 方法(参数: 类型, …) -> 结论;
///     stream "方法名" fn 方法(参数: 类型, …) -> 每一条;
///     register "方法名" fn 方法(参数: 类型, …) => callback(载荷) -> 结论;   // 回调可选
/// }
/// ```
macro_rules! services {
    ($(
        $(#[doc = $doc:literal])*
        $name:literal => $trait:ident as $key:ident $(, $flag:ident)* {
            $(
                $(#[doc = $mdoc:literal])*
                $kind:ident $wire:literal fn $method:ident ( $($arg:ident : $ty:ty),* $(,)? )
                    $(-> $out:ty)? $(=> callback($cin:ty) -> $cout:ty)?;
            )*
        }
    )*) => {
        $(
            $(#[doc = $doc])*
            pub trait $trait: Send + Sync {
                $(
                    services!(@method [$(#[doc = $mdoc])*] $kind $method ($($arg: $ty),*) $($out)?);
                )*
            }

            #[doc = concat!("`", $name, "` 的提供方以这个键提供 [`", stringify!($trait), "`]。")]
            pub const $key: ftai_framework::ServiceKey<dyn $trait> =
                ftai_framework::ServiceKey::new(concat!("pluginApi/", $name));
        )*

        /// 按服务名与方法名把插件进程的调用交给提供方。`args` 是按位置的参数数组。
        pub fn dispatch(
            ctx: &ftai_framework::Context,
            service: &str,
            method: &str,
            args: serde_json::Value,
            invocation: $crate::service::Invocation<'_>,
        ) -> $crate::service::Dispatched {
            use $crate::service::{ApiError, Dispatched};
            match (service, method) {
                $($(
                    ($name, $wire) => {
                        if is_internal($name) && !invocation.caller.first_party {
                            return Dispatched::Now(Err(ApiError::new(
                                "forbidden",
                                format!("service `{}` is only available to first-party plugins", $name),
                            )));
                        }
                        let Some(api) = ctx.get($key) else {
                            return Dispatched::Now(Err(ApiError::new(
                                "unavailable",
                                format!("service `{}` is not available", $name),
                            )));
                        };
                        services!(@dispatch $kind api $method args invocation ($($arg: $ty),*))
                    }
                )*)*
                _ => Dispatched::Now(Err(ApiError::new(
                    "unknown_method",
                    format!("unknown service method `{service}.{method}`"),
                ))),
            }
        }

        /// 服务是否只给一方插件。
        fn is_internal(service: &str) -> bool {
            match service {
                $($name => services!(@internal $($flag)*),)*
                _ => false,
            }
        }

        /// 全部服务，按定义顺序。
        pub fn services(cfg: &ts_rs::Config) -> Vec<$crate::service::ServiceMeta> {
            vec![$(
                $crate::service::ServiceMeta {
                    name: $name,
                    key: $key.name(),
                    doc: concat!($($doc, "\n"),*).trim_ascii(),
                    internal: services!(@internal $($flag)*),
                    wrapped: services!(@wrapped $($flag)*),
                    methods: vec![$(
                        $crate::service::MethodMeta {
                            name: $wire,
                            kind: services!(@kind $kind),
                            doc: concat!($($mdoc, "\n"),*).trim_ascii(),
                            args: vec![$(($crate::service::camel(stringify!($arg)), <$ty as ts_rs::TS>::name(cfg))),*],
                            output: services!(@output cfg $($out)?),
                            callback: services!(@callback cfg $($cin, $cout)?),
                        },
                    )*],
                },
            )*]
        }

        /// 把服务里出现的类型交给收集器（声明去重由收集器负责）。
        fn visit_service_types(collect: &mut $crate::Collect<'_>, internal: bool) {
            $(
                if services!(@internal $($flag)*) == internal {
                    $(
                        $(collect.add::<$ty>();)*
                        $(collect.add::<$out>();)?
                        $(collect.add::<$cin>(); collect.add::<$cout>();)?
                    )*
                }
            )*
        }
    };

    (@method [$($attr:tt)*] register $method:ident ($($arg:ident : $ty:ty),*)) => {
        $($attr)*
        fn $method(
            &self,
            registration: &$crate::service::Registration,
            $($arg: $ty),*
        ) -> anyhow::Result<()>;
    };
    (@method [$($attr:tt)*] call $method:ident ($($arg:ident : $ty:ty),*) $out:ty) => {
        $($attr)*
        fn $method(
            &self,
            caller: &$crate::service::Caller,
            $($arg: $ty),*
        ) -> futures::future::BoxFuture<'static, anyhow::Result<$out>>;
    };
    (@method [$($attr:tt)*] stream $method:ident ($($arg:ident : $ty:ty),*) $out:ty) => {
        $($attr)*
        fn $method(
            &self,
            caller: &$crate::service::Caller,
            $($arg: $ty),*
        ) -> futures::stream::BoxStream<'static, anyhow::Result<$out>>;
    };

    (@dispatch register $api:ident $method:ident $args:ident $invocation:ident ($($arg:ident : $ty:ty),*)) => {
        match $crate::service::decode::<($($ty,)*)>($args) {
            Err(error) => Dispatched::Now(Err(error)),
            Ok(($($arg,)*)) => {
                let registration = ($invocation.register)();
                Dispatched::Now(
                    $api.$method(&registration, $($arg),*)
                        .map(|()| serde_json::Value::Null)
                        .map_err(ApiError::from_anyhow),
                )
            }
        }
    };
    (@dispatch call $api:ident $method:ident $args:ident $invocation:ident ($($arg:ident : $ty:ty),*)) => {
        match $crate::service::decode::<($($ty,)*)>($args) {
            Err(error) => Dispatched::Now(Err(error)),
            Ok(($($arg,)*)) => {
                let future = $api.$method(&$invocation.caller, $($arg),*);
                Dispatched::Later(Box::pin(async move {
                    $crate::service::encode(future.await.map_err(ApiError::from_anyhow)?)
                }))
            }
        }
    };
    (@dispatch stream $api:ident $method:ident $args:ident $invocation:ident ($($arg:ident : $ty:ty),*)) => {
        match $crate::service::decode::<($($ty,)*)>($args) {
            Err(error) => Dispatched::Now(Err(error)),
            Ok(($($arg,)*)) => Dispatched::Stream(Box::pin(futures::StreamExt::map(
                $api.$method(&$invocation.caller, $($arg),*),
                |item| $crate::service::encode(item.map_err(ApiError::from_anyhow)?),
            ))),
        }
    };

    (@kind call) => { $crate::service::MethodKind::Call };
    (@kind register) => { $crate::service::MethodKind::Register };
    (@kind stream) => { $crate::service::MethodKind::Stream };
    (@output $cfg:ident) => { "void".to_owned() };
    (@output $cfg:ident $out:ty) => { <$out as ts_rs::TS>::name($cfg) };
    (@callback $cfg:ident) => { None };
    (@callback $cfg:ident $cin:ty, $cout:ty) => {
        Some((<$cin as ts_rs::TS>::name($cfg), <$cout as ts_rs::TS>::name($cfg)))
    };
    (@internal) => { false };
    (@internal internal $($rest:ident)*) => { true };
    (@internal $other:ident $($rest:ident)*) => { services!(@internal $($rest)*) };
    (@wrapped) => { false };
    (@wrapped wrapped $($rest:ident)*) => { true };
    (@wrapped $other:ident $($rest:ident)*) => { services!(@wrapped $($rest)*) };
}

pub(crate) use services;

/// `stream` 方式：扩展点表里还没有流式方法（第一个是插件直接调用模型），用一份只有流式方法的表核对分派与元数据。
#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use ftai_framework::App;
    use futures::stream::{self, BoxStream, StreamExt};
    use serde_json::{Value, json};

    use super::{ApiError, Caller, Dispatched, Invocation, MethodKind, Registration};

    #[allow(dead_code)]
    mod table {
        services! {
            /// 演示。
            "demo" => DemoApi as DEMO_API {
                /// 从 1 数到 `to`；`to` 为 0 时唯一的一条是错误。
                stream "count" fn count(to: u32) -> u32;
            }

            "secret" => SecretApi as SECRET_API, internal {
                stream "follow" fn follow() -> String;
            }
        }
    }

    struct Demo;

    impl table::DemoApi for Demo {
        fn count(&self, _caller: &Caller, to: u32) -> BoxStream<'static, anyhow::Result<u32>> {
            if to == 0 {
                return stream::iter([Err(ApiError::new("empty", "nothing to count").into())])
                    .boxed();
            }
            stream::iter((1..=to).map(Ok)).boxed()
        }
    }

    struct Secret;

    impl table::SecretApi for Secret {
        fn follow(&self, _caller: &Caller) -> BoxStream<'static, anyhow::Result<String>> {
            stream::empty().boxed()
        }
    }

    fn no_registration() -> Registration {
        panic!("stream methods do not register")
    }

    fn invocation(first_party: bool) -> Invocation<'static> {
        Invocation {
            caller: Caller {
                plugin: Some("demo".to_owned()),
                first_party,
                app: None,
                capabilities: crate::Capabilities::ALL,
                process: 0,
            },
            register: &no_registration,
        }
    }

    async fn items(dispatched: Dispatched) -> Vec<Result<Value, ApiError>> {
        match dispatched {
            Dispatched::Stream(stream) => stream.collect().await,
            _ => panic!("expected a stream"),
        }
    }

    #[tokio::test]
    async fn stream_methods_yield_encoded_items() {
        let app = App::new();
        let ctx = app.context();
        ctx.provide(table::DEMO_API, Arc::new(Demo) as Arc<dyn table::DemoApi>)
            .unwrap();
        ctx.provide(
            table::SECRET_API,
            Arc::new(Secret) as Arc<dyn table::SecretApi>,
        )
        .unwrap();

        let counted = items(table::dispatch(
            ctx,
            "demo",
            "count",
            json!([3]),
            invocation(false),
        ));
        assert_eq!(counted.await, [Ok(json!(1)), Ok(json!(2)), Ok(json!(3))]);
        // 提供方给的错误码原样带出，作为最后一条
        let failed = items(table::dispatch(
            ctx,
            "demo",
            "count",
            json!([0]),
            invocation(false),
        ));
        assert_eq!(
            failed.await,
            [Err(ApiError::new("empty", "nothing to count"))]
        );

        // 参数错误与内部服务的拒绝就地给出，不开流
        let invalid = table::dispatch(ctx, "demo", "count", json!(["x"]), invocation(false));
        assert!(matches!(
            invalid,
            Dispatched::Now(Err(ApiError {
                code: "invalid_params",
                ..
            }))
        ));
        let forbidden = table::dispatch(ctx, "secret", "follow", json!([]), invocation(false));
        assert!(matches!(
            forbidden,
            Dispatched::Now(Err(ApiError {
                code: "forbidden",
                ..
            }))
        ));
        let allowed = table::dispatch(ctx, "secret", "follow", json!([]), invocation(true));
        assert!(items(allowed).await.is_empty());
    }

    #[test]
    fn stream_methods_are_described_with_their_item_type() {
        let services = table::services(&crate::ts_config());
        let method = &services[0].methods[0];
        assert_eq!(
            (method.name, method.kind, method.output.as_str()),
            ("count", MethodKind::Stream, "number")
        );
        assert_eq!(method.args, [("to".to_owned(), "number".to_owned())]);
        assert_eq!(method.callback, None);
    }
}
