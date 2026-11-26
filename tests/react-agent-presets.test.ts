import { expect, it, vi } from "vitest";
import type { AgentPresetRoster, AgentPresetsService } from "@/services/agent-presets.service";
import { createAgentPresets, presetDescription, presetMissing, presetName, presetsSelectable } from "@/stores/react/agent-presets";

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);

const roster: AgentPresetRoster = {
  defaultId: "ftai",
  presets: [
    { id: "ftai", isDefault: true, builtin: true },
    { id: "role", name: "Role", description: "Plays a role", isDefault: false, builtin: false, plugin: "@acme/roles" },
    { id: "bare", isDefault: false, builtin: false },
  ],
};

it("名册在跟随宿主：连上时给一份，之后的推送替换；改默认失败时提示", async () => {
  let push: ((roster: AgentPresetRoster) => void) | undefined;
  const stop = vi.fn();
  const service: AgentPresetsService = {
    watch: (onRoster) => { push = onRoster; return stop; },
    setDefault: vi.fn(async (preset: string) => { if (preset === "missing") throw new Error("agent-preset/not-found"); }),
  };
  const showNotice = vi.fn();
  const presets = createAgentPresets(service, { showNotice } as never, t);
  expect(presets.store.getState().roster).toBeNull();
  presets.connect();
  presets.connect();
  push!(roster);
  expect(presets.store.getState().roster).toEqual(roster);
  // 预设没了之后提示里仍写名字：见过的名字留着
  push!({ defaultId: "ftai", presets: [roster.presets[0]!] });
  expect(presets.store.getState().names).toEqual({ role: "Role" });
  expect(await presets.setDefault("role")).toBe(true);
  expect(service.setDefault).toHaveBeenCalledWith("role");
  expect(await presets.setDefault("missing")).toBe(false);
  expect(showNotice).toHaveBeenCalledWith("error", "shell.preferenceSaveFailed");
  expect(presets.store.getState().busy).toBe(false);
  presets.dispose();
  expect(stop).toHaveBeenCalledTimes(1);
});

it("两个以上预设才给出选择；会话用的预设不在名册里才算不在", () => {
  expect(presetsSelectable(null)).toBe(false);
  expect(presetsSelectable({ defaultId: "ftai", presets: [roster.presets[0]!] })).toBe(false);
  expect(presetsSelectable(roster)).toBe(true);
  expect(presetMissing(null, "gone")).toBe(false);
  expect(presetMissing(roster, undefined)).toBe(false);
  expect(presetMissing(roster, "ftai")).toBe(false);
  expect(presetMissing(roster, "role")).toBe(false);
  expect(presetMissing(roster, "gone")).toBe(true);
});

it("内置预设的名字与说明按语言给，插件的用它给的，没给名字时用 id", () => {
  expect(presetName(roster.presets[0]!, t)).toBe("chat.composer.agentPreset.builtinName");
  expect(presetDescription(roster.presets[0]!, t)).toBe("chat.composer.agentPreset.builtinDescription");
  expect(presetName(roster.presets[1]!, t)).toBe("Role");
  expect(presetDescription(roster.presets[1]!, t)).toBe("Plays a role");
  expect(presetName(roster.presets[2]!, t)).toBe("bare");
  expect(presetDescription(roster.presets[2]!, t)).toBeUndefined();
});
