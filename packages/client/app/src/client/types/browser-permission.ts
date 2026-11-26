/**
 * 浏览器权限（站点访问、上传）在界面一侧用到的形状。判定在 Rust 宿主的核心插件 browser，
 * 这里的类型都取自它的边界类型（`@/types/host/browser`，由 Rust 生成），只多一个后端上下文用的请求形状与审批卡上显示的内容。
 */
import type { BrowserKind, BrowserPermissionAsk as BrowserPermissionWireAsk } from "@/types/host/browser";

export type { BrowserPermissionGrant, BrowserPermissionKind, BrowserPermissionResult } from "@/types/host/browser";

export type BrowserPermissionBrowser = BrowserKind;

/** 两个后端上下文的 requestPermission 参数：浏览器由上下文自己填。 */
export type BrowserPermissionAsk = Omit<BrowserPermissionWireAsk, "browser">;

/** 卡片要显示的内容（取第一个发起请求的那一次）。 */
export type BrowserPermissionCard = BrowserPermissionWireAsk;
