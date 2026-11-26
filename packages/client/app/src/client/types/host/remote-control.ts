// 由 Rust 宿主 ftai-plugin-remote-control 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-remote-control --test typescript

/**
 * 同账号登记的一台被控端（`ftaiRemoteControl.devices`）。
 */
export type RemoteDevice = { serverId: string, name: string, 
/**
 * Rust 的系统名（macos、linux、windows）。
 */
os: string, online: boolean, 
/**
 * 这台机器自己（安装标识相同）。
 */
current: boolean, };

/**
 * 被控端对控制端放开的一个宿主协议方法。
 */
export type RemoteHostMethod = { name: string, stream: boolean, };

/**
 * `ftaiRemoteControl.connect` 的推送。
 */
export type RemoteConnectEvent = { "type": "pairing", code: string, } | { "type": "ready", connection: number, methods: Array<RemoteHostMethod>, } | { "type": "frame", frame: unknown, } | { "type": "joined", credential: RemoteJoinKey, };

/**
 * 控制端共享的附加凭据去向。
 */
export type RemoteJoinKey = "none" | "stored" | "rejected";

/**
 * `ftaiRemoteControl.startJoin` 的结果：`code` 放进给用户复制的安装命令，`joinId` 用来跟进与连接。
 */
export type RemoteJoinStart = { joinId: string, code: string, 
/**
 * 多少秒后过期。
 */
expiresIn: number, };

/**
 * `ftaiRemoteControl.watchJoin` 的推送：同一步只推一次，`online`、`denied`、`expired` 之后流结束。
 */
export type RemoteJoinEvent = { "type": "waiting" } | { "type": "pending", deviceName: string, ip: string | null, verificationUri: string, } | { "type": "approved" } | { "type": "online", serverId: string, } | { "type": "denied" } | { "type": "expired" } | { "type": "unreachable" };
