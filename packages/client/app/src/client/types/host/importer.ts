// 由 Rust 宿主 ftai-plugin-importer 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-importer --test typescript

export type ImportStatus = { state: ImportState, 
/**
 * 按执行顺序，只含已经开始的类别。
 */
steps: Array<ImportStepProgress>, };

/**
 * 导入失败的原因：稳定的错误码由界面翻译，`message` 只进日志与报告的详情。
 */
export type ImportFailure = { code: string, message: string, };

/**
 * 一类数据（凭据、配置、项目、会话……）的进度。计数含以前几轮已经完成的项。
 */
export type ImportStepProgress = { kind: string, 
/**
 * 这一轮在旧数据里找到的项数。
 */
total: number, done: number, 
/**
 * 其中这一轮新导入的项数：界面据此判断这一轮是不是真的导入了东西。
 */
imported: number, 
/**
 * 按规则不导入的项（如远程项目里的会话）。
 */
skipped: number, failed: number, 
/**
 * 这一类的旧数据整体读不了（文件损坏等），这时计数都为 0。
 */
error?: ImportFailure, };

/**
 * 这一轮导入的进度：`idle` 宿主刚起还没开始，`running` 正在跑，`finished` 这一轮跑完（其中可能有失败项），
 * `stopped` 中途停下（插件停用、宿主退出或台账写不进去），下次启动接着跑。
 */
export type ImportState = "idle" | "running" | "finished" | "stopped";

/**
 * 这一轮的导入报告：跑的过程中逐项累积，下一轮开始时重来。
 */
export type ImportReport = { status: ImportStatus, 
/**
 * 按执行顺序。
 */
items: Array<ImportReportItem>, 
/**
 * 已导入的会话里只作为旧内容记录留下（新界面不显示）的条数，按种类。
 */
legacy: { [key in string]: number }, };

/**
 * 导入报告里的一项：没导入的（跳过、失败），或导入了但带说明的。
 */
export type ImportReportItem = { kind: string, 
/**
 * 旧数据里认出这一项的键（如旧会话 id）。
 */
key: string, 
/**
 * 给人看的名字（会话标题、项目名等）；键本身就能看懂的没有。
 */
label?: string, status: UnitStatus, 
/**
 * `skipped` 的原因码。
 */
reason?: string, 
/**
 * `failed` 的原因。
 */
error?: ImportFailure, 
/**
 * `done` 的项里没能照原样带过来的部分（原因码），如手机端建的会话的来源。
 */
notes?: Array<string>, };

/**
 * 单元的结果。
 */
export type UnitStatus = "done" | "skipped" | "failed";

/**
 * 已导入的会话与项目在旧版里存在界面一侧的状态，由界面并入自己的偏好。
 */
export type ImportedLocalStates = { 
/**
 * 新会话 id → 本机状态；没有内容的会话不列出。
 */
sessions: { [key in string]: ImportedLocalState }, 
/**
 * 旧版置顶的项目导入后的工作区 id，按旧侧栏的顺序。
 */
pinnedProjectIds: Array<string>, };

/**
 * 一个导入会话在旧版里的本机状态，字段同界面的 `SessionLocalState`，只有有内容的字段。草稿里的附件、引用等原样交给界面。
 */
export type ImportedLocalState = { draft?: string, draftGoal?: boolean, draftAttachments?: Array<JsonValue>, draftReferences?: Array<JsonValue>, draftReviewComments?: Array<JsonValue>, draftSkills?: Array<JsonValue>, promptHistory?: Array<string>, unreadAfterStream?: boolean, };

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;
