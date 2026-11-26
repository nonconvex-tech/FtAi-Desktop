/**
 * 登录主体的套餐信息查询：读取个人主体与各公司主体的当前套餐。
 *
 * 数据来自业务后端的 joined_companies 接口，由宿主插件 ftai-account 以登录身份取回；账号服务的
 * current-user 响应里没有套餐字段，因此单独拉取，供「选择主体」页与「切换组织」弹窗展示套餐徽标。
 * 徽标是辅助信息，失败时调用方静默降级。
 */
import { accountHost } from "@/services/account-host";
import { AccountRemoteError } from "@/services/auth.service";
import type {
  LoginSubjectSubscriptions,
  SubjectSubscription,
} from "@/lib/login-subject";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function parseSubjectSubscription(value: unknown): SubjectSubscription | undefined {
  if (!isRecord(value)) return undefined;
  return {
    planKey: stringValue(value.plan_key) ?? null,
    planName: stringValue(value.plan_name) ?? null,
  };
}

/** 校验并转换 joined_companies 响应；任何形状不符都回退为空集合而不是抛错。 */
export function parseLoginSubjectSubscriptions(payload: unknown): LoginSubjectSubscriptions {
  if (!isRecord(payload)) return { companies: {} };

  const companies: Record<string, SubjectSubscription> = {};
  const list = payload.companies;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = stringValue(item.id);
      const subscription = parseSubjectSubscription(item.subscription);
      if (id && subscription) companies[id] = subscription;
    }
  }

  return {
    personal: parseSubjectSubscription(payload.personal_subscription),
    companies,
  };
}

/** 读取当前登录用户的套餐信息；未登录时返回空集合。 */
export async function fetchLoginSubjectSubscriptions(
  signal?: AbortSignal,
): Promise<LoginSubjectSubscriptions> {
  let payload: unknown;
  try {
    payload = await accountHost.subjectPlans(signal);
  } catch (error) {
    if (error instanceof AccountRemoteError && error.code === "signedOut") return { companies: {} };
    throw error;
  }
  return parseLoginSubjectSubscriptions(payload);
}
