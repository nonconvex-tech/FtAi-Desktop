import type { User, UserCompany } from "../types/index.ts";

/** 套餐徽标视觉档位，按 plan_key 映射（对齐 Web 端 PlanLabel）。 */
export type SubjectPlanVariant = "free" | "plus" | "pro" | "team" | "enterprise";

/** 登录主体：个人账号或某个公司。 */
export interface LoginSubject {
  /** 个人主体固定用该常量，公司主体用公司 id。 */
  id: string;
  name: string;
  avatar?: string;
  kind: "personal" | "company";
  /**
   * 是否为当前激活主体。
   *
   * 登录选择页把它读作「上次使用」，切换弹窗把它读作「当前」——
   * 两处语境不同但依据同一个 `activeCompanyId`，故模型里只保留这一个事实。
   */
  active: boolean;
  /** 套餐展示名（如「专业版」「Team」）；未知或未加载时为空，不展示徽标。 */
  planLabel?: string;
  /** 套餐徽标视觉档位，按 plan_key 决定；缺失时按 free 展示。 */
  planVariant?: SubjectPlanVariant;
}

/** 单个主体的套餐信息，来自 joined_companies 接口。 */
export interface SubjectSubscription {
  /** 套餐 key；标准套餐按 key 本地化，避免后端下发单一语言文案。 */
  planKey?: string | null;
  /** 非标准套餐的展示名；仅在无标准 key 映射时使用。 */
  planName?: string | null;
}

/** 各登录主体的套餐信息集合。 */
export interface LoginSubjectSubscriptions {
  personal?: SubjectSubscription;
  companies: Record<string, SubjectSubscription>;
}

/** 个人主体的列表标识；后端公司 id 是数字串，不会与之冲突。 */
export const PERSONAL_SUBJECT_ID = "personal";

/**
 * 把当前用户展开成可选择的登录主体列表。
 *
 * 个人主体恒在首位：它不依赖公司成员关系，是任何账号都能回落的主体。
 * `activeCompanyId` 为 null 表示上次用的是个人模式，与「公司 id 为 '0'」
 * 是两回事，因此这里按 null 判定而不是按取值是否为空判定。
 */
export function buildLoginSubjects(user: User | null): LoginSubject[] {
  if (!user) return [];

  const activeCompanyId = user.activeCompanyId ?? null;
  const personal: LoginSubject = {
    id: PERSONAL_SUBJECT_ID,
    name: user.name,
    avatar: user.avatar,
    kind: "personal",
    active: activeCompanyId === null,
  };

  const companies = (user.availableCompanies ?? []).map((company: UserCompany): LoginSubject => ({
    id: company.id,
    name: company.name,
    avatar: company.avatar,
    kind: "company",
    active: company.id === activeCompanyId,
  }));

  return [personal, ...companies];
}

/**
 * 主体在选择列表里的默认选中项。
 *
 * 优先选当前激活的主体，让重复登录的用户直接确认即可；该公司已被移除成员
 * 关系时不会出现在列表里，此时回落到首项（个人主体）。
 */
export function defaultLoginSubject(subjects: LoginSubject[]): LoginSubject | null {
  return subjects.find((subject) => subject.active) ?? subjects[0] ?? null;
}

/**
 * 是否存在可切换的其它主体。
 *
 * 账号菜单只在真的有另一个主体可去时才显示「切换组织」：仅有个人主体时
 * 该入口点开也只能选回自己，属于无效入口。
 */
export function canSwitchLoginSubject(user: User | null): boolean {
  return buildLoginSubjects(user).length > 1;
}

/** 主体 id 转换为切换接口需要的 companyId：个人模式为 null。 */
export function subjectCompanyId(subject: LoginSubject): string | null {
  return subject.kind === "personal" ? null : subject.id;
}

/** 从套餐集合中取出某个主体对应的订阅信息。 */
export function subjectSubscription(
  subject: Pick<LoginSubject, "id" | "kind"> | undefined,
  plans: LoginSubjectSubscriptions,
): SubjectSubscription | undefined {
  if (!subject) return undefined;
  return subject.kind === "company" ? plans.companies[subject.id] : plans.personal;
}

/**
 * 标准套餐 key 到本地化键与视觉档位（对齐 Web 端 PlanLabel）的映射；未知 key 回退后端 plan_name，
 * 视觉档位回退 free。新增套餐只改这一张表。
 */
const SUBJECT_PLANS: Record<string, { labelKey: string; variant: SubjectPlanVariant }> = {
  personal_free: { labelKey: "selectSubject.plans.personalFree", variant: "free" },
  personal_plus: { labelKey: "selectSubject.plans.personalPlus", variant: "plus" },
  personal_pro: { labelKey: "selectSubject.plans.personalPro", variant: "pro" },
  business_free: { labelKey: "selectSubject.plans.businessFree", variant: "free" },
  business_team: { labelKey: "selectSubject.plans.businessTeam", variant: "team" },
  business_enterprise: { labelKey: "selectSubject.plans.businessEnterprise", variant: "enterprise" },
};

/**
 * 解析主体套餐徽标的视觉档位。
 *
 * 按 plan_key 而非主体类型（个人/团队）决定配色：团队免费版走免费档中性样式，
 * 避免误用企业版黑金渐变；个人付费档与团队商业版各自呈现对应视觉层级。
 */
export function resolveSubjectPlanVariant(
  subscription: SubjectSubscription | undefined,
): SubjectPlanVariant {
  const key = subscription?.planKey?.trim();
  return (key ? SUBJECT_PLANS[key]?.variant : undefined) ?? "free";
}

/**
 * 解析主体套餐徽标文案。
 *
 * 标准套餐按 plan_key 本地化，不采用后端 plan_name——那是单一语言文案，会盖过
 * 界面语言（例如中文界面下显示英文 Enterprise）。非标准套餐没有本地化键，才
 * 展示后端 plan_name。plan_key 不认识且 plan_name 也为空时原样回退该 key，两者
 * 都为空才按免费档展示——保证有订阅信息时徽标上总有一个可读的等级。
 */
export function resolveSubjectPlanLabel(
  subscription: SubjectSubscription | undefined,
  t: (key: string) => string,
): string | undefined {
  if (!subscription) return undefined;

  const labelKey = subscription.planKey ? SUBJECT_PLANS[subscription.planKey]?.labelKey : undefined;
  if (labelKey) {
    const translated = t(labelKey);
    if (translated && translated !== labelKey) return translated;
  }

  const name = subscription.planName?.trim();
  if (name) return name;
  return subscription.planKey?.trim() || t("selectSubject.plans.free");
}
