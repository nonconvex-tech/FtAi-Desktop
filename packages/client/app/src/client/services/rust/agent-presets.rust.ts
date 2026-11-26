/**
 * Agent 预设（契约见 agent-presets.service.ts）：Rust 宿主协议的 `agentPresets.watch`、`agentPresets.setDefault`（宿主侧
 * apps/rust-host/crates/agent/src/remote.rs）。只做 IO。
 */
import type { AgentPresetsService } from "@/services/agent-presets.service";
import type { AgentPresetRoster } from "@/types/host/agent-presets";
import { rustRequest, rustWatch } from "./rust-client";

export const agentPresetsServiceRust: AgentPresetsService = {
  watch: (onRoster) => rustWatch<AgentPresetRoster>("agentPresets.watch", null, onRoster),
  async setDefault(agentPreset) {
    await rustRequest("agentPresets.setDefault", { agentPreset });
  },
};
