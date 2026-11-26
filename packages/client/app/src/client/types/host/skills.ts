// 由 Rust 宿主 ftai-plugin-skills 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-skills --test typescript

/**
 * 管理页的列表：全部 Skill（含关掉的、被盖住的）与读不出来的条目。
 */
export type SkillList = { skills: Array<SkillEntry>, issues: Array<SkillIssue>, };

/**
 * 管理页列出的一个 Skill。
 */
export type SkillEntry = { 
/**
 * 开关用的键：SKILL.md 的真实路径；内置的是 `builtin:<名字>`，能力包里的是 `pack:<能力包 id>/<相对能力包根的路径>`，
 * 插件注册的是 `plugin:<插件名>/<名字>`。
 */
id: string, name: string, description: string, displayName?: string, shortDescription?: string, 
/**
 * SKILL.md 的真实路径；插件注册的是它给的路径，没给时同 `id`。
 */
path: string, scope: SkillScope, 
/**
 * 插件注册的 Skill 的正文（没有文件可读）；目录里的 Skill 从 `path` 读。
 */
content?: string, 
/**
 * 能力包里的：所属能力包的 id。能力包关着时这个 Skill 不生效，不论自己的开关。
 */
pack?: string, enabled: boolean, 
/**
 * 开着却没生效：被这个更优先的同名 Skill（SKILL.md 路径）盖住。
 */
shadowedBy?: string, modelInvocable: boolean, userInvocable: boolean, 
/**
 * 在用户目录里直属，能从界面卸载。
 */
uninstallable: boolean, installedFrom?: SkillInstallOrigin, };

/**
 * 从界面装上的 Skill 记下的来源（`.ftai-install.json`，新旧版共用）。
 */
export type SkillInstallOrigin = { sourceType: SkillInstallSourceType, 
/**
 * 本地路径、`<git 地址>#<ref>` 或跳转后的最终地址。
 */
source: string, };

/**
 * 安装来源的类型。读 `.ftai-install.json` 时不认识的值整条作废（同旧版）。
 */
export type SkillInstallSourceType = "local" | "git" | "url" | "document";

/**
 * 来源（同旧版的作用域）：项目里的、用户的、能力包里的、应用内置的，以及插件注册的。
 */
export type SkillScope = "repo" | "user" | "pack" | "system" | "plugin";

/**
 * 一个读不出来的条目。
 */
export type SkillIssue = { 
/**
 * 出问题的 SKILL.md、目录或 `skills.json`。
 */
path: string, code: SkillIssueCode, 
/**
 * 技术说明（YAML 报错、系统错误、写错的名字），原样显示。
 */
detail?: string, };

/**
 * 读不出 Skill 的原因（同 0.12 的 SkillIssueCode）。
 */
export type SkillIssueCode = "unreadable" | "frontmatter-missing" | "frontmatter-invalid" | "description-missing" | "name-invalid" | "invocation-invalid";

/**
 * `ftaiSkills.watch` 的推送：Skill 有了变化（连上时先推一次），界面重新读列表。
 */
export type SkillEvent = { "type": "changed" };

/**
 * 安装来源：本地目录、git 仓库、zip 链接、单个 SKILL.md 链接（deep link 用）。
 */
export type SkillInstallSource = { "type": "local", path: string, } | { "type": "git", url: string, ref?: string, } | { "type": "url", url: string, } | { "type": "document", url: string, name: string, };

/**
 * 输入框斜杠菜单里用户能调用的一个 Skill，由本插件的 `invocable` 列出。
 */
export type InvocableSkill = { name: string, description: string, 
/**
 * SKILL.md 的真实路径；插件注册的同 `SkillEntry.path`。
 */
path: string, 
/**
 * 来源：`repo`、`user`、`pack`、`system`、`plugin`。
 */
source: SkillScope, };
