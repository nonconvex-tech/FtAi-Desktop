/**
 * 输入框斜杠菜单的 Skill 条目：宿主列出的用户可调用的 Skill（`ftaiSkills.invocable`）换成界面的 Skill。
 */
import type { Skill } from "@/types";

/** 宿主插件 skills 给的来源，与能力中心的作用域同一套值。 */
const SKILL_SCOPES = new Set(["repo", "user", "pack", "system", "plugin"]);

/**
 * 宿主列出的 Skill 换成界面的 Skill 条目。作用域取宿主给的来源（项目 Skill 在菜单里排在前面并标为「项目」，
 * 内置的据此显示本地化的名字）；别的提供方给的来源按路径判断，在工作目录之下的算项目 Skill。
 * 没有路径的（不是来自文件系统）没法在输入框里落成 chip，不列出。
 */
export function composerSkill(cwd: string, skill: { name: string; description: string; path?: string; source: string }): Skill | null {
  if (skill.path === undefined) return null;
  const normalized = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const inProject = cwd !== "" && normalized(skill.path).startsWith(`${normalized(cwd)}/`);
  return {
    id: skill.path,
    name: skill.name,
    configName: skill.name,
    description: skill.description,
    enabled: true,
    createdAt: 0,
    path: skill.path,
    scope: SKILL_SCOPES.has(skill.source) ? skill.source : inProject ? "repo" : "user",
  };
}
