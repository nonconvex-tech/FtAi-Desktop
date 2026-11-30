import { vi } from "vitest";
import { applicationFixture, channel } from "./react-application";
import type { CapabilityServices } from "@/stores/react/capabilities";
import type { PluginManagerService } from "@/services/plugin-manager.service";
import type { SkillEntry } from "@/services/skill.service";
import type { PackEntry } from "@/services/plugin.service";
export const testPack = (id = "proof@manual"): PackEntry => ({
  id,
  name: "proof",
  namespace: "manual",
  displayName: "Proof",
  description: "Local proof",
  version: "1.0.0",
  builtin: false,
  enabled: true,
  path: "/proof",
  apps: [],
  hooks: [],
});
export const testSkill = (
  id = "/proof/SKILL.md",
  pack?: string,
): SkillEntry => ({
  id,
  name: "proof",
  path: id,
  description: "Skill proof",
  enabled: true,
  scope: pack ? "pack" : "user",
  modelInvocable: true,
  userInvocable: true,
  uninstallable: !pack,
  ...(pack ? { pack } : {}),
});
export function capabilitiesFixture() {
  const f = applicationFixture(),
    skills = channel<[]>("skills", []),
    plugins = channel<[]>("plugins", []);
  const services: CapabilityServices = {
    packs: {
      ...f.services.composer.packs,
      setEnabled: vi.fn(async () => {}),
      install: vi.fn(async () => ({ pack: testPack() })),
      installFromMarket: vi.fn(async (name: string) =>
        testPack(`${name}@market`),
      ),
      uninstall: vi.fn(async () => {}),
    },
    skills: {
      list: vi.fn(async () => ({ skills: [testSkill()], issues: [] })),
      setEnabled: vi.fn(async () => {}),
      install: vi.fn(async () => "/proof/SKILL.md"),
      uninstall: vi.fn(async () => {}),
      readDocument: vi.fn(async () => "# Proof"),
      onChanged: skills.subscribe,
    },
    mcp: {
      ...f.services.composer.mcp,
      resources: vi.fn(async () => ({ resources: [], resourceTemplates: [] })),
      add: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      setEnabled: vi.fn(async () => {}),
      login: vi.fn(async () => "https://example.com/oauth"),
      rememberApproval: vi.fn(),
      readAppResource: vi.fn(),
      callAppTool: vi.fn(),
    },
    market: vi.fn(async () => ({ categories: [], packs: [] })),
    chooseDirectory: vi.fn(async () => null),
    openExternal: vi.fn(async () => {}),
    tracking: {
      trackSkillInstall: vi.fn(),
      trackSkillToggle: vi.fn(),
      trackPluginToggle: vi.fn(),
      trackMcpToggle: vi.fn(),
    },
  };
  // 宿主每次订阅先推一次，之后开关在别处变了再推（tsPlugins.watchSwitches）
  const switchListeners = new Set<() => void>();
  const management: PluginManagerService = {
    listPlugins: vi.fn(async () => []),
    listFeaturePlugins: vi.fn(async () => []),
    installPlugin: vi.fn(async () => {}),
    setPluginEnabled: vi.fn(async () => {}),
    removePlugin: vi.fn(async () => ({ leftBehind: false })),
    pluginStorage: vi.fn(async () => []),
    removePluginData: vi.fn(async () => {}),
    setFeaturePluginEnabled: vi.fn(async () => {}),
    installFromMarket: vi.fn(async () => {}),
    installBatchFromMarket: vi.fn(async (items: readonly { name: string }[]) => ({ succeeded: items.map((item) => item.name), failed: [] })),
    market: vi.fn(async () => ({ categories: [], plugins: [] })),
    marketReadme: vi.fn(async () => ""),
    installedReadme: vi.fn(async () => null),
    inspect: vi.fn(async (name: string, version?: string) => ({
      name, version: version ?? null, publisher: "alice", publishedAt: version ? "2026-11-01T08:00:00.000Z" : null,
      contract: version ? "^2.3.0" : null, capabilities: version ? ["approval.answer"] : null,
    })),
    registry: vi.fn(async () => "npmmirror" as const),
    setRegistry: vi.fn(async (registry) => registry),
    onSwitchesChanged: vi.fn((handler: () => void) => {
      switchListeners.add(handler);
      handler();
      return () => { switchListeners.delete(handler); };
    }),
  };
  return {
    ...f,
    skills,
    plugins,
    capabilities: services,
    management,
    /** 开关在别处（命令行、插件自己的入口）变了。 */
    switchesChanged: () => { for (const listener of switchListeners) listener(); },
    services: {
      ...f.services,
      capabilities: services,
      pluginManagement: management,
      composer: {
        ...f.services.composer,
        packs: services.packs,
        mcp: services.mcp,
      },
    },
  };
}
