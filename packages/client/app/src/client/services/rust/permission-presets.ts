/**
 * 界面的三种权限模式与宿主权限预设的对应（宿主侧 apps/rust-host/crates/agent/src/permissions.rs）。
 * 请求批准同旧版是只读工作区：写入工作区也要申请，读取范围见宿主侧的 apps/rust-host/crates/agent/src/sandbox/scope.rs。
 */
import type { ChatRunSetup } from "@/services/chat.service";
import type { PermissionMode } from "@/types";
import type { PromptRequest } from "./protocol";

const PRESET_BY_MODE: Record<PermissionMode, string> = {
  request: "read-only",
  autoReview: "guardian",
  full: "danger-full-access",
};

export function presetOfMode(mode: PermissionMode): string {
  return PRESET_BY_MODE[mode];
}

/** 预设名换回界面的权限模式；界面不提供的预设（如 workspace-write）返回 null。 */
export function modeOfPreset(preset: string): PermissionMode | null {
  for (const [mode, candidate] of Object.entries(PRESET_BY_MODE) as [PermissionMode, string][]) {
    if (candidate === preset) return mode;
  }
  return null;
}

/** 一次运行要对齐的会话设置（宿主协议形状）：发送与创建 Goal 共用。 */
export function sessionSetupOf(request: ChatRunSetup): NonNullable<PromptRequest["setup"]> {
  return {
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    permissionPreset: presetOfMode(request.permissionMode),
    provider: request.providerName,
    model: request.model,
    ...(request.effort === undefined ? {} : { reasoningEffort: request.effort }),
    ...(request.serviceTier === undefined ? {} : { serviceTier: request.serviceTier }),
    ...(request.batchDeadlineMinutes === undefined ? {} : { batchDeadlineMinutes: request.batchDeadlineMinutes }),
  };
}
