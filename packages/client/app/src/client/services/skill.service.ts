/**
 * Skill：目录、开关与安装都在 Rust 宿主的核心插件 skills 上（apps/rust-host/plugins/skills），用户的 Skill 在 `$FTAI_HOME/skills`，
 * 开关在 `FTAI_HOST_HOME/skills.json`。界面只镜像宿主的列表：Skill 目录、开关或安装卸载变了，宿主经 `watch` 推一次，
 * 订阅方重新读列表。SKILL.md 的正文经文件插件读。
 */
import type { SkillInstallSource, SkillIssue, SkillList } from "@/types/host/skills";
import type { AsyncControlOptions } from "@/lib/async-control";
import { ftaiFiles } from "./rust/files.rust";
import { RustHostError } from "./rust/rust-client";
import { ftaiSkills } from "./rust/skills.rust";

export type { SkillEntry, SkillInstallSource, SkillIssue, SkillIssueCode, SkillList } from "@/types/host/skills";

/**
 * 宿主拒绝的原因（稳定的错误码，界面翻译）：
 * - 安装：`sourceInvalid`（来源不合规或取不到，`detail` 是技术说明，只记日志）、`sourceNotDirectory`、`sourceTooLarge`、
 *   `sourceUnreadable`、`documentMissing`、`multipleSkills`、`invalidFolderName`、`invalidSkill`（`issue` 是问题代码）、
 *   `conflict`、`symlinkUnsupported`、`writeFailed`；
 * - 卸载：`notUninstallable`、`notFound`、`writeFailed`；
 * - 开关：`stateUnreadable`（`skills.json` 读不了，`detail` 原样显示）、`writeFailed`；
 * - `failed`：其余失败（连接断开等），`detail` 是说明。
 */
export type SkillErrorCode =
  | "sourceInvalid"
  | "sourceNotDirectory"
  | "sourceTooLarge"
  | "sourceUnreadable"
  | "documentMissing"
  | "multipleSkills"
  | "invalidFolderName"
  | "invalidSkill"
  | "conflict"
  | "symlinkUnsupported"
  | "writeFailed"
  | "notUninstallable"
  | "notFound"
  | "stateUnreadable"
  | "failed";

export class SkillError extends Error {
  constructor(
    readonly code: SkillErrorCode,
    readonly detail = "",
    /** `invalidSkill` 时 SKILL.md 的问题代码。 */
    readonly issue?: SkillIssue["code"],
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "SkillError";
  }
}

// 错误码与 details 的键照 0.12；认不出的码落到 `failed`
const CODES: Record<string, SkillErrorCode> = {
  "ftai-skills/source-invalid": "sourceInvalid",
  "ftai-skills/source-not-directory": "sourceNotDirectory",
  "ftai-skills/source-too-large": "sourceTooLarge",
  "ftai-skills/source-unreadable": "sourceUnreadable",
  "ftai-skills/document-missing": "documentMissing",
  "ftai-skills/multiple-skills": "multipleSkills",
  "ftai-skills/invalid-folder-name": "invalidFolderName",
  "ftai-skills/invalid-skill": "invalidSkill",
  "ftai-skills/conflict": "conflict",
  "ftai-skills/symlink-unsupported": "symlinkUnsupported",
  "ftai-skills/write-failed": "writeFailed",
  "ftai-skills/not-uninstallable": "notUninstallable",
  "ftai-skills/not-found": "notFound",
  "ftai-skills/state-unreadable": "stateUnreadable",
};

/** 宿主的失败翻成 {@link SkillError}：说明取 `details.reason`，其次 `details.detail`，都没有时用宿主的说明。 */
function fail(code: string, message: string, details: unknown): never {
  const known = details as { reason?: unknown; detail?: unknown; issue?: unknown } | undefined;
  const detail = typeof known?.reason === "string" ? known.reason : typeof known?.detail === "string" ? known.detail : message;
  throw new SkillError(CODES[code] ?? "failed", detail, typeof known?.issue === "string" ? known.issue as SkillIssue["code"] : undefined);
}

/** 只翻译宿主的失败，撤销等其余异常原样抛出。 */
async function rescue<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof RustHostError) return fail(error.code, error.message, error.details);
    throw error;
  }
}

const handlers = new Set<() => void>();

function subscribe(handler: () => void): () => void {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
}

let watching = false;

/**
 * 第一个订阅者到来时常驻订阅，之后一直跟随。宿主重启后 `rustWatch` 自动重订，宿主每次订阅先推一次 changed，
 * 订阅方因此重新读列表。
 */
function watch(): void {
  if (watching) return;
  watching = true;
  ftaiSkills.watch(() => {
    for (const handler of handlers) handler();
  });
}

export const skillService = {
  /**
   * 全部 Skill（含关掉的与被同名盖住的）与读不出来的条目。
   * @param cwd - 当前会话的工作目录；给了才列出项目里的 Skill。
   */
  async list(cwd?: string): Promise<SkillList> {
    return rescue(ftaiSkills.list(cwd));
  },

  /** 打开或关掉；`id` 是列表条目的 `id`。 */
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    await rescue(ftaiSkills.setEnabled(id, enabled));
  },

  /** 安装到用户目录，返回 SKILL.md 的路径。撤销会停掉下载与 git。 */
  async install(source: SkillInstallSource, control: AsyncControlOptions = {}): Promise<string> {
    return rescue(ftaiSkills.add(source, control.signal));
  },

  /** 卸载用户目录里的 Skill。 */
  async uninstall(path: string): Promise<void> {
    await rescue(ftaiSkills.delete(path));
  },

  /** SKILL.md 的原文：经文件插件读。 */
  async readDocument(path: string): Promise<string> {
    const { data } = await ftaiFiles.read(path);
    return new TextDecoder().decode(data);
  },

  /** 宿主推送的变化（收到后重读列表）；返回取消订阅。 */
  onChanged(handler: () => void): () => void {
    const unsubscribe = subscribe(handler);
    watch();
    return unsubscribe;
  },
};
