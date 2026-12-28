// 由 Rust 宿主 ftai-plugin-remote-control 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-remote-control --test typescript

/**
 * 界面看的状态（`ftaiRemoteControl.watch` 的推送）。
 */
export type RemoteControlState = { 
/**
 * 「功能与插件」里这一行的开关「允许远程控制这台电脑」。
 */
enabled: boolean, 
/**
 * 连接到这台机器要不要配对确认：关着时也能改，开着时当场生效。
 */
pairing: RemotePairingMode, connection: RemoteControlConnection, 
/**
 * 本机最近一次成功连上中继服务的毫秒时间戳；未连接时为 null。
 */
connectedAt: number | null, 
/**
 * 本机的名称、系统、架构、版本与局域网 IP。
 */
localDevice: RemoteLocalDevice, 
/**
 * 服务端给这台桌面端的 id（二维码用）；还没登记上时为 null。
 */
serverId: string | null, 
/**
 * 桌面端的默认权限模式：界面告诉这里的，或手机改的；界面还没告诉过时为 null。
 */
permissionMode: PermissionMode | null, 
/**
 * 控制端打开着的会话：手机旧协议看着的，与控制端经宿主协议订阅着事件流的。界面不自动关掉其中的提问，会话行上标「打开着」。
 */
drivenSessionIds: Array<string>, 
/**
 * 此刻正连在本机上的控制端连接列表（含已配对与临时连接）。
 */
activeConnections: Array<RemoteActiveConnection>, 
/**
 * 等待本机确认的配对请求，按到达顺序。
 */
pairingRequests: Array<RemotePairingRequest>, 
/**
 * 当前账号已配对的手机。
 */
trustedDevices: Array<RemoteTrustedDevice>, 
/**
 * 用添加码接入（`ftaiRemoteControl.join`）的进展，给命令行看；没用过添加码时为 null。
 */
join: RemoteJoinState | null, };

/**
 * 此刻正连在本机上的一条控制端连接（手机小程序或另一台桌面端）。
 */
export type RemoteActiveConnection = { 
/**
 * 本次连接标识（`ftaiRemoteControl.disconnectConnection` 用）。
 */
connectionId: number, deviceId: string, deviceName: string, 
/**
 * 对端在 `initialize` 里报的客户端名称（如 `FtAi Desktop`、小程序名）。
 */
clientName: string | null, 
/**
 * 对端在 `initialize` 里报的客户端版本。
 */
clientVersion: string | null, 
/**
 * 此刻是否在已配对名单内；关掉配对确认时临时连入的设备为 false。
 */
trusted: boolean, 
/**
 * 建立连接的毫秒时间戳。
 */
connectedAt: number, 
/**
 * 最近一次收到消息的毫秒时间戳。
 */
lastActiveAt: number, 
/**
 * 这条连接当前正在查看或订阅的会话数。
 */
activeSessionCount: number, };

/**
 * 一台未配对的手机完成握手后等本机用户确认的请求（界面 `watch` 状态的 `pairingRequests`）。
 * 不带验证码：用户照手机上显示的输入，由宿主比对（见模块说明）。
 */
export type RemotePairingRequest = { requestId: string, deviceId: string, deviceName: string, 
/**
 * 过期时间（毫秒时间戳），过期按拒绝处理。
 */
expiresAt: number, };

/**
 * 已与这台电脑配对、之后免确认的手机（界面 `watch` 状态的 `trustedDevices`）。
 */
export type RemoteTrustedDevice = { deviceId: string, deviceName: string, 
/**
 * 配对时间（毫秒时间戳）。
 */
pairedAt: number, 
/**
 * 最近一次连接时间（毫秒时间戳，精度一分钟）。
 */
lastSeenAt: number, };

/**
 * 界面的三种权限模式，桌面端与手机端共用一份（存在界面的偏好里）。
 */
export type PermissionMode = "request" | "autoReview" | "full";

/**
 * 到服务端的长连接状态（界面显示）。
 */
export type RemoteControlConnection = "disabled" | "connecting" | "connected" | "errored" | "replaced" | "paused";

export type RemoteJoinState = { status: RemoteJoinStatus, 
/**
 * `paired` 时有意义。
 */
credential: RemoteJoinKey, };

/**
 * 控制端共享的附加凭据去向。
 */
export type RemoteJoinKey = "none" | "stored" | "rejected";

/**
 * 这次添加进行到哪一步（`watch` 状态的 `join.status`）。
 */
export type RemoteJoinStatus = "waiting" | "paired" | "failed" | "expired";

/**
 * 本机作为被控端展示给界面的身份与环境摘要。
 */
export type RemoteLocalDevice = { name: string, os: string, arch: string, appVersion: string, localIp: string | null, unattended: boolean, };

/**
 * 连接到这台机器要不要在本机确认配对。
 */
export type RemotePairingMode = "required" | "none";

/**
 * 本机对配对请求的答复结果（`ftaiRemoteControl.respondPairing` 的返回）。
 */
export type RemotePairingAnswer = "approved" | "rejected" | "mismatch" | "locked" | "gone";

/**
 * `ftaiRemoteControl.watchPeerTools` 的推送。
 */
export type RemotePeerTools = { capabilities: Array<RemotePeerCapability>, devices: Array<RemotePeerDevice>, 
/**
 * 新的在前。
 */
calls: Array<RemotePeerCall>, };

/**
 * 给用户看的名字，中英两份，界面按当前语言取。
 */
export type LocalizedText = { en: string, zh: string, };

/**
 * 一次调用的记录，不含结果。
 */
export type RemotePeerCall = { id: number, serverId: string, capabilityId: string, label: LocalizedText, title: LocalizedText, 
/**
 * 截短的参数。
 */
summary: string, status: RemotePeerCallStatus, startedAt: number, finishedAt: number | null, };

export type RemotePeerCallStatus = "running" | "succeeded" | "failed" | "cancelled" | "denied";

/**
 * 本机声明的一项能力，界面据此列出共享开关。
 */
export type RemotePeerCapability = { id: string, label: LocalizedText, 
/**
 * 此刻能不能用；不能用时授权照样记着，能用了自动恢复。
 */
available: boolean, };

/**
 * 一台被控端的共享情况：此刻连着的，与以前打开过共享的。
 */
export type RemotePeerDevice = { serverId: string, connected: boolean, 
/**
 * 对方认得跨端工具；没连着时不知道，为 false。
 */
supported: boolean, 
/**
 * 对方的身份与打开共享时不同：共享已停用，要重新打开。
 */
identityChanged: boolean, 
/**
 * 用户打开了共享的能力。
 */
shared: Array<string>, };
