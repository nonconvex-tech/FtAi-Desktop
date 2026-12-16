import type { SkillIssueCode } from "@/types/host/skills";
import type { ChatSkill, Skill } from "@/types";

type SkillPresentationSource = Pick<ChatSkill, "name"> &
  Partial<Pick<ChatSkill, "displayName" | "path" | "scope">> &
  Partial<Pick<Skill, "configName" | "description" | "shortDescription" | "pluginId">>;

type Translate = (key: string) => string;

const SKILL_CREATOR_NAME = "skill-creator";
const SKILL_CREATOR_SYSTEM_PATH_SUFFIX = "/skills/.system/skill-creator/SKILL.md";
const DOCUMENTS_PLUGIN_ID = "documents@builtin";

function normalizedSkillPath(skill: SkillPresentationSource) {
  return skill.path?.replace(/\\/g, "/") || "";
}

function isBundledSkillCreator(skill: SkillPresentationSource) {
  const configName = skill.configName || skill.name;
  if (configName !== SKILL_CREATOR_NAME) return false;

  // 历史消息没有保存 scope，允许通过内置 Skill 的稳定落盘路径恢复本地化展示。
  return skill.scope === "system" || normalizedSkillPath(skill).endsWith(SKILL_CREATOR_SYSTEM_PATH_SUFFIX);
}

function isBuiltinDocuments(skill: SkillPresentationSource) {
  if (skill.pluginId === DOCUMENTS_PLUGIN_ID) return true;
  return normalizedSkillPath(skill).includes("/plugins/cache/builtin/documents/");
}

export function skillDisplayName(skill: SkillPresentationSource, t: Translate) {
  if (isBundledSkillCreator(skill)) return t("builtInSkills.skillCreator.title");
  if (isBuiltinDocuments(skill)) return t("builtInSkills.documents.title");
  return skill.displayName || skill.name;
}

export function skillDisplayDescription(skill: SkillPresentationSource, t: Translate) {
  if (isBundledSkillCreator(skill)) return t("builtInSkills.skillCreator.description");
  if (isBuiltinDocuments(skill)) return t("builtInSkills.documents.description");
  return skill.shortDescription || skill.description || "";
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
