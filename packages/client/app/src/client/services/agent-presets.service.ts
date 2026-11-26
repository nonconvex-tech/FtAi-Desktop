/**
 * Agent 预设：内置的 `ftai` 加插件注册的。新对话在建立时定下预设，之后不能换；默认预设
 * 由用户在设置里选，存在宿主（宿主侧见 apps/rust-host/crates/agent 的 presets.rs）。
 */
import type { AgentPresetRoster, AgentPresetRow } from "@/types/host/agent-presets";

export type { AgentPresetRoster, AgentPresetRow };

/** 内置预设的 id（不换任何东西的 FtAi）。 */
export const BUILTIN_PRESET = "ftai";

export interface AgentPresetsService {
  /** 跟随名册：连上时先给一份，之后注册、撤销或改默认时再给。返回停止跟随。 */
  watch(onRoster: (roster: AgentPresetRoster) => void): () => void;
  /** 改默认预设（新对话不选时用它）；没有这个预设时抛 `RustHostError`（`agent-preset/not-found`）。 */
  setDefault(agentPreset: string): Promise<void>;
}
