import { test, expect } from "vitest";
import {
  skillDisplayDescription,
  skillDisplayName,
} from "@/lib/skill-presentation.ts";

const messages: Record<string, string> = {
  "builtInSkills.skillCreator.title": "技能创建器",
  "builtInSkills.skillCreator.description": "创建或更新技能",
  "builtInSkills.documents.title": "文档",
  "builtInSkills.documents.description": "创建、读取和更新文档",
};
const t = (key: string) => messages[key] ?? key;

test("内置 Skill Creator 使用本地化标题与简介", () => {
  const skill = {
    name: "Skill Creator",
    configName: "skill-creator",
    description: "Create or update a skill",
    shortDescription: "Create or update a skill",
    path: "/tmp/.ftai/skills/.system/skill-creator/SKILL.md",
    scope: "system",
  };

  expect(skillDisplayName(skill, t)).toBe("技能创建器");
  expect(skillDisplayDescription(skill, t)).toBe("创建或更新技能");
});

test("历史消息缺少 scope 时仍可按内置路径本地化", () => {
  const skill = {
    name: "skill-creator",
    displayName: "skill-creator",
    path: "C:\\Users\\demo\\.ftai\\skills\\.system\\skill-creator\\SKILL.md",
  };

  expect(skillDisplayName(skill, t)).toBe("技能创建器");
});

test("项目中同名 Skill 保留自身标题与简介", () => {
  const skill = {
    name: "Project Skill Creator",
    configName: "skill-creator",
    description: "Project-specific instructions",
    path: "/repo/.ftai/skills/skill-creator/SKILL.md",
    scope: "repo",
  };

  expect(skillDisplayName(skill, t)).toBe("Project Skill Creator");
  expect(skillDisplayDescription(skill, t)).toBe("Project-specific instructions");
});

test("内置 Documents Skill 使用本地化标题与简介", () => {
  const skill = {
    name: "documents",
    pluginId: "documents@builtin",
    description: "Create documents",
  };

  expect(skillDisplayName(skill, t)).toBe("文档");
  expect(skillDisplayDescription(skill, t)).toBe("创建、读取和更新文档");
});

test("历史 Documents Skill 可按内置插件路径恢复本地化", () => {
  const skill = {
    name: "documents",
    displayName: "documents",
    path: "C:\\Users\\demo\\.ftai\\plugins\\cache\\builtin\\documents\\1.0.0\\skills\\documents\\SKILL.md",
  };

  expect(skillDisplayName(skill, t)).toBe("文档");
});
