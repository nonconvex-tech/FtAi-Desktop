export type SettingsTabId = "account" | "general" | "models" | "network" | "keybindings"

export const SETTINGS_TABS: { id: SettingsTabId; label: string }[] = [
  { id: "account", label: "账户" },
  { id: "general", label: "常规" },
  { id: "models", label: "模型" },
  { id: "network", label: "网络" },
  { id: "keybindings", label: "快捷键" },
]

export interface SettingsVariantProps {
  tab: SettingsTabId
  onSelectTab: (next: SettingsTabId) => void
}
