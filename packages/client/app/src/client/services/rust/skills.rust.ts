/**
 * Skill：Rust 宿主的插件 skills（宿主协议 `ftaiSkills.*`，apps/rust-host/plugins/skills），方法与 0.12 的 remote 一一对应，
 * 参数改按名字传。失败抛 `RustHostError`，错误码同 0.12（`ftai-skills/*`，来源不合规是 `ftai-install/source-invalid`）。
 */
import type { SkillEvent, SkillInstallSource, SkillList } from "@/types/host/skills";
import { rustRequest, rustWatch } from "./rust-client";

export const ftaiSkills = {
  list: (cwd?: string): Promise<SkillList> => rustRequest("ftaiSkills.list", { cwd }),
  setEnabled: (id: string, enabled: boolean): Promise<void> => rustRequest("ftaiSkills.setEnabled", { id, enabled }),
  /** 安装到用户目录，返回 SKILL.md 的路径；`signal` 中止时宿主停掉下载与 git。 */
  add: (source: SkillInstallSource, signal?: AbortSignal): Promise<string> => rustRequest("ftaiSkills.add", { source }, signal),
  delete: (path: string): Promise<void> => rustRequest("ftaiSkills.delete", { path }),
  /** 常驻订阅变化推送（每次订阅宿主先推一次 `changed`），返回停止订阅。 */
  watch: (onEvent: (event: SkillEvent) => void): (() => void) => rustWatch("ftaiSkills.watch", null, onEvent),
};
