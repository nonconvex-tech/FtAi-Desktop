import type { SkillIssueCode } from "@/types/host/skills";
import type { ChatSkill, Skill } from "@/types";

type SkillPresentationSource = Pick<ChatSkill, "name"> &
  Partial<Pick<ChatSkill, "displayName" | "path" | "scope">> &
  Partial<Pick<Skill, "configName" | "description" | "shortDescription" | "pluginId">>;

type Translate = (key: string) => string;

const SKILL_CREATOR_NAME = "skill-creator";
const SKILL_CREATOR_SYSTEM_PATH_SUFFIX = "/skills/.system/skill-creator/SKILL.md";
/** 随应用分发的 Skill（`scope` 为 system）按名字取本地化文案：`builtInSkills.<键>.title`、`.description`。 */
const BUILTIN_SKILL_KEYS = new Map([
  [SKILL_CREATOR_NAME, "skillCreator"],
  ["plugin-dev", "pluginDev"],
]);
const DOCUMENTS_PLUGIN_ID = "documents@builtin";

function normalizedSkillPath(skill: SkillPresentationSource) {
  return skill.path?.replace(/\\/g, "/") || "";
}

function builtinSkillKey(skill: SkillPresentationSource): string | undefined {
  const configName = skill.configName || skill.name;
  const key = BUILTIN_SKILL_KEYS.get(configName);
  if (key === undefined) return undefined;
  if (skill.scope === "system") return key;
  // 历史消息没有保存 scope：Skill Creator 允许通过旧版内置 Skill 的稳定落盘路径恢复本地化展示。
  return configName === SKILL_CREATOR_NAME && normalizedSkillPath(skill).endsWith(SKILL_CREATOR_SYSTEM_PATH_SUFFIX)
    ? key
    : undefined;
}

function isBuiltinDocuments(skill: SkillPresentationSource) {
  if (skill.pluginId === DOCUMENTS_PLUGIN_ID) return true;
  return normalizedSkillPath(skill).includes("/plugins/cache/builtin/documents/");
}

export function skillDisplayName(skill: SkillPresentationSource, t: Translate) {
  const builtin = builtinSkillKey(skill);
  if (builtin) return t(`builtInSkills.${builtin}.title`);
  if (isBuiltinDocuments(skill)) return t("builtInSkills.documents.title");
  return skill.displayName || skill.name;
}

export function skillDisplayDescription(skill: SkillPresentationSource, t: Translate) {
  const builtin = builtinSkillKey(skill);
  if (builtin) return t(`builtInSkills.${builtin}.description`);
  if (isBuiltinDocuments(skill)) return t("builtInSkills.documents.description");
  return skill.shortDescription || skill.description || "";
}

/** 目录里的 Skill 变成草稿与消息上记的那份；只用于有本机路径的 Skill。 */
export function toChatSkill(skill: Skill, t: Translate): ChatSkill {
  const path = skill.path!;
  return {
    id: path,
    name: skill.configName || skill.name,
    displayName: skillDisplayName(skill, t),
    path,
    scope: skill.scope,
    pluginId: skill.pluginId,
  };
}

const SCOPE_KEYS = new Map([
  ["repo", "chat.composer.projectSkill"],
  ["plugin", "chat.composer.pluginSkill"],
  ["pack", "chat.composer.packSkill"],
]);

/** 输入框里 Skill 的来源标记：项目里的、能力包里的、插件注册的，其余（用户的、内置的）都算全局。 */
export function skillScopeKey(scope: string | undefined): string {
  return SCOPE_KEYS.get(scope ?? "") ?? "chat.composer.globalSkill";
}

const ISSUE_KEYS: Record<SkillIssueCode, string> = {
  "unreadable": "capabilityCenter.skills.issues.unreadable",
  "frontmatter-missing": "capabilityCenter.skills.issues.frontmatterMissing",
  "frontmatter-invalid": "capabilityCenter.skills.issues.frontmatterInvalid",
  "description-missing": "capabilityCenter.skills.issues.descriptionMissing",
  "name-invalid": "capabilityCenter.skills.issues.nameInvalid",
  "invocation-invalid": "capabilityCenter.skills.issues.invocationInvalid",
};

/** 宿主报的 Skill 问题代码对应的文案键（能力中心的问题列表与安装失败共用）。 */
export function skillIssueKey(code: SkillIssueCode): string {
  return ISSUE_KEYS[code];
}
