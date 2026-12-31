// 由 Rust 宿主 ftai-agent 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-agent --test typescript

/**
 * 模型目录（`ModelCatalogView`）。
 */
export type ModelCatalog = { 
/**
 * 注册了的路由，账号自带的通道在前、各按注册顺序；藏起来的模型与没有模型的路由不列。
 */
providers: Array<CatalogProvider>, 
/**
 * 新会话的默认模型：存着的原样给出（同 0.12）；没有存过时用路由给的默认模型（FTAI 的两条路由由服务端配置下发），
 * 都没有时为 None。存着的不在目录里时（切换了登录主体、模型下线）不在这里改：界面对账号托管路由改用
 * `route_default_selection`，对其余来源留空、请用户重选；命令行与远程控制各自回落到可用的模型。
 */
defaultSelection: ModelSelection | null, 
/**
 * 路由给的默认模型（FTAI 的两条路由由服务端配置下发），不看本机存着的上一次的选择；没有路由给时不下发。
 * 界面据此把用户从不推荐的模型引到账号配置的默认模型上，也在切换登录主体使原来的账号托管模型失效后改用它；不能用
 * `default_selection`：那是用户自己上次用的。
 */
routeDefaultSelection?: ModelSelection, 
/**
 * 新会话默认用 Orchestrator 时，是目录里的哪一项（它的模型 id）：上一次选的是那一项、它现在还在目录里。这时
 * `default_selection` 是它的规划模型，不认识这个模式的读者（插件、远程控制）照普通模型用。
 */
defaultOrchestrator?: string, };

export type CatalogModel = { id: string, name: string, 
/**
 * 可选的推理强度（宿主给出的顺序）；模型不支持选择时为空。
 */
reasoningEfforts: Array<string>, defaultReasoningEffort?: string, 
/**
 * 模型选择器展示的资料；注册方没给时不下发（第三方提供方的模型都没有）。
 */
profile?: ModelProfile, 
/**
 * 只有 Orchestrator 项（[`crate::orchestrator::model_id`]）有：它用的两个模型在这条路由上的 id，界面据此显示这一轮
 * 实际在跑的是哪个模型。
 */
orchestrator?: CatalogOrchestrator, };

/**
 * Orchestrator 项用的两个模型（同一条路由上的模型 id）。
 */
export type CatalogOrchestrator = { planner: string, executor: string, };

/**
 * 模型选择器展示的资料。只在界面上显示，不进模型上下文，也不写进会话日志。
 */
export type ModelProfile = { tags: Array<ModelTag>, description?: ModelDescription, 
/**
 * 是否接受图片输入；未知时不给。
 */
multimodal?: boolean, 
/**
 * 上下文窗口；未知时不给。不用 `ModelSpec::context_window`：那里未知时已经填了默认值。
 */
contextWindow?: number, };

/**
 * 模型选择器上的标识，文案由界面按语言翻译。只作提示，不影响选择与排序。
 */
export type ModelTag = "recommended" | "expensive" | "not_recommended" | "beta";

/**
 * 模型的一句话说明。两种语言一起给：界面切换语言时不用重新拉取。
 */
export type ModelDescription = { "zh-CN": string, "en-US": string, };

export type CatalogProvider = { name: string, displayName: string, subscription?: boolean, models: Array<CatalogModel>, };

export type ModelSelection = { providerName: string, model: string, reasoningEffort?: string, };
