import { getManagedModelExtension } from "./managed-provider-registry";

/**
 * 宿主插件 ftai-account 按登录身份发布的托管模型路由（见 apps/rust-host/plugins/ftai-account/src/models.rs 的
 * FTAI_ROUTE）；其余可选托管模型路由由已注册的扩展声明。路由 id 会写进会话的模型选择，改名要同步。
 */
export const FTAI_PROVIDER = "ftai";
export const FTAI_FINANCE_PROVIDER = "ftai-finance-assistant";

/** 由账号或已注册托管模型扩展决定、不能在设置里编辑的模型路由。 */
export function isManagedProvider(name: string): boolean {
  return (
    name === FTAI_PROVIDER ||
    name === FTAI_FINANCE_PROVIDER ||
    name === getManagedModelExtension()?.providerId
  );
}
