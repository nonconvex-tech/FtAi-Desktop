// 由 Rust 宿主 ftai-plugin-computer-use 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-computer-use --test typescript

/**
 * 卡片上的光标：画面内的比例（0～1），`pulse` 每点击一次加 1。
 */
export type ComputerUseViewCursor = { x: number, y: number, pulse: number, };

/**
 * 一张卡片：一个被本轮操作过的窗口。
 */
export type ComputerUseViewCard = { 
/**
 * 窗口号；界面一半拿它当卡片 id（转成字符串）。
 */
windowId: number, 
/**
 * 应用的包名（切到前台时用）。
 */
bundleId: string, 
/**
 * 悬停时显示的应用名；没有已知的名字时是包名。
 */
label: string, 
/**
 * 应用图标的地址；取不到时没有这个字段。
 */
icon?: string, 
/**
 * 画面宽高比（宽/高），按窗口的尺寸算；未知时为 null。
 */
aspect: number | null, 
/**
 * 最近一次被操作的时刻（Unix 毫秒）。
 */
activeAt: number, 
/**
 * 本轮以完成结束（完成态）。以别的原因结束的一轮不经过完成态，卡片直接从整组里消失。
 */
done: boolean, 
/**
 * 光标位置；本轮还没有带落点的动作、或已是完成态时为 null。
 */
cursor: ComputerUseViewCursor | null, };

/**
 * `ftaiComputerUse.views` 的参数。
 */
export type ComputerUseViewsParams = { sessionId: string, };

/**
 * `ftaiComputerUse.frames` 的参数。界面一半按卡片实际显示的像素给 `maxEdge`（量不到时 800），`fps: 30`；
 * 小程序把长边夹到协议上限（`VIEW_STREAM_MAX_EDGE`，1600），帧率夹到 30。
 */
export type ComputerUseFramesParams = { sessionId: string, windowId: number, maxEdge: number, fps: number, };

/**
 * `ftaiComputerUse.frames` 推的一条：第一条是解码配置，之后每条一帧（H.264，base64）。
 */
export type ComputerUseFrameItem = { "kind": "config", 
/**
 * 编解码器字符串，如 `avc1.640032`。
 */
codec: string, 
/**
 * 编码后的像素宽高。
 */
width: number, height: number, 
/**
 * avcC 解码器配置记录，base64；帧是 Annex B 格式时没有。
 */
description?: string, } | { "kind": "frame", 
/**
 * H.264 数据，base64。
 */
data: string, 
/**
 * 是不是关键帧。
 */
key: boolean, 
/**
 * 时间戳，微秒。
 */
ts: number, };

/**
 * `ftaiComputerUse.focusWindow` 的参数。
 */
export type ComputerUseFocusWindowParams = { sessionId: string, windowId: number, };

/**
 * 开关的线上形状（读与写共用）。
 */
export type ComputerUseCursorSetting = { 
/**
 * 在屏幕上显示操控光标。默认 true。
 */
showCursor: boolean, };

/**
 * 托盘里会话下的一个应用。
 */
export type ComputerUseUsedApp = { 
/**
 * 应用的包名。
 */
bundleId: string, 
/**
 * 应用显示名；认不得时是包名。
 */
appName: string, };

/**
 * 托盘用：一个会话在用的应用，最近用的在前（宿主 `busy` 流推的列表元素）。
 */
export type ComputerUseInUse = { sessionId: string, apps: Array<ComputerUseUsedApp>, };
