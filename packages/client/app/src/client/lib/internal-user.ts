import type { User } from "../types/index.ts";

/**
 * 内部用户所属的特殊公司 id，对应接口的 `context.active_company_id`。
 *
 * 后端把公司 id（i64）序列化为字符串下发，因此这里比较的是 `"0"` 而不是 `0`。
 * id 为 0 的公司是人为插入的特殊记录，用于统一圈定内部功能的可见范围。
 */
export const INTERNAL_COMPANY_ID = "0";

/**
 * 判断用户是否属于内部用户：当且仅当当前激活公司是内部公司。
 *
 * 只认当前上下文，不再回退到可切换公司列表。登录时用户已显式选择本次使用的
 * 主体，激活公司就是其真实意图；若沿用「可切换列表里有内部公司即放行」，
 * 用户明确选了外部主体后仍会看到内部功能，与所选身份不符。
 *
 * 未登录、个人模式（`activeCompanyId` 为 null）或旧接口字段缺失时一律拒绝，
 * 避免在身份信息不确定时错误放行。
 *
 * 此判定只决定界面是否显示内部入口，不是权限边界。新增内部功能时，凡是会读写内部数据
 * 或消耗公司额度的，权限必须由服务端裁决，或由宿主侧的凭据与授权名单把关
 * （换人登录时由对应的宿主插件按归属清理），不能只依赖本函数。
 */
export function isInternalUser(user: User | null): boolean {
  return user?.activeCompanyId === INTERNAL_COMPANY_ID;
}
