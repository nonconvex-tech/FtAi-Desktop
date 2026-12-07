export type SubpageSliceTabId =
  | "ts-plugin-detail"
  | "pack-detail"
  | "skill-detail"
  | "mcp-detail"
  | "mcp-editor"
  | "device-subpages"
  | "feature-subpages"

export type SubpageSliceVariant = "baseline" | "pure-modern"

export const SUBPAGE_SLICE_TABS: {
  id: SubpageSliceTabId
  label: string
  group: "capabilities" | "devices" | "features"
}[] = [
  { id: "ts-plugin-detail", label: "插件详情", group: "capabilities" },
  { id: "pack-detail", label: "能力包详情", group: "capabilities" },
  { id: "skill-detail", label: "技能详情", group: "capabilities" },
  { id: "mcp-detail", label: "MCP 详情", group: "capabilities" },
  { id: "mcp-editor", label: "MCP 编辑", group: "capabilities" },
  { id: "device-subpages", label: "设备添加与向导", group: "devices" },
  { id: "feature-subpages", label: "功能页向导与弹层", group: "features" },
]
