export type RightWorkspaceVariant = "baseline" | "refined"

export type RightWorkspaceSceneId = "document-file" | "browser" | "review"

export const RIGHT_WORKSPACE_SCENES: { id: RightWorkspaceSceneId; label: string; desc: string }[] = [
  { id: "document-file", label: "文档 PDF 与文件预览", desc: "对比标签条、PDF 阅读台托底、悬浮翻页条、目录树与全胶囊打开方式" },
  { id: "browser", label: "内置浏览器与新标签页", desc: "对比全胶囊软凹槽地址栏、联想下拉浮层与新标签页现代工具网格卡" },
  { id: "review", label: "代码 Review 审阅面板", desc: "对比范围切换、吸顶文件头、Diff 阅读层次与底部暂存提交卡" },
]
