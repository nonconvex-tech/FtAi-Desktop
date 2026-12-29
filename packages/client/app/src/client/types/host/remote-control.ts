// 由 Rust 宿主 ftai-plugin-remote-control 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-remote-control --test typescript

/**
 * 同账号登记的一台被控端（`ftaiRemoteControl.devices`）。
 */
export type RemoteDevice = { serverId: string, name: string, 
/**
 * Rust 的系统名（macos、linux、windows）。
 */
os: string, 
/**
 * Rust 的架构名（aarch64、x86_64）；服务端未返回时为空串。
 */
arch: string, 
/**
 * 登记时报给服务端的宿主版本号；未知时为 null。
 */
appVersion: string | null, online: boolean, 
/**
 * 最近一次在线的毫秒时间戳（服务端返回，用于离线设备展示）；未知时为 null。
 */
lastOnlineAt: number | null, 
/**
 * 这台机器自己（安装标识相同）。
 */
current: boolean, };

/**
 * 被控端对控制端放开的一个宿主协议方法。
 */
export type RemoteHostMethod = { name: string, stream: boolean, };

/**
 * 被控端在 `initialize` 响应里附带的环境摘要（经端到端加密通道传给控制端，不经中转服务端明文暴露）。
 *
 * 新加的项一律 `default`：两端版本常常不同，旧版被控端不报。取值会增加的（沙箱、开机自启的状况）用字符串：枚举遇到不认识的
 * 取值时整份都解析不出来，连版本与系统也丢了。
 */
export type RemoteHostInfo = { appVersion: string, os: string, arch: string, localIp: string | null, unattended: boolean, 
/**
 * 主目录，控制端据此把路径缩写成 `~`。
 */
homeDir: string | null, 
/**
 * 不在项目里的新对话在哪个目录运行。
 */
defaultDir: string | null, 
/**
 * 命令沙箱的状况（只有 Linux 报）：`ready`、`missing`（没装 bubblewrap）、`unusable`（装了但系统不让用）。不是 `ready`
 * 时对话里的命令都要逐条批准。
 */
commandSandbox: string | null, 
/**
 * 装好沙箱并让它生效的命令；`missing` 时才有。
 */
sandboxInstallCommand: string | null, 
/**
 * 开机自启的状况（只有命令行安装在 Linux 上的报）：`enabled`、`needsLinger`（设置过，但没人登录时不会起来）、`off`、
 * `unsupported`（没有用户级 systemd）。
 */
autostart: string | null, 
/**
 * 让开机自启生效的命令；`needsLinger`、`off` 时才有。
 */
autostartFixCommand: string | null, };

/**
 * `ftaiRemoteControl.connect` 的推送。
 */
export type RemoteConnectEvent = { "type": "pairing", code: string, } | { "type": "ready", connection: number, methods: Array<RemoteHostMethod>, 
/**
 * 被控端在 `initialize` 里附带的环境摘要（版本、系统架构、局域网 IP 与运行模式）。
 */
hostInfo: RemoteHostInfo | null, } | { "type": "frame", frame: unknown, } | { "type": "joined", credential: RemoteJoinKey, };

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
