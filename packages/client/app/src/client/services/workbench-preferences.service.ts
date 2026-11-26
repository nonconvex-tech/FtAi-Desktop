import {
  normalizeChangeViewOptions,
  type ChangeViewOptions,
} from "@/lib/change-view-options";
import { CHANGE_SCOPE_OPTIONS, type ChangeScope } from "@/lib/change-scope";

/** 延续旧版写下的本机显示偏好；不改变宿主存储、键名和快照格式。 */
export interface WorkbenchPreferencesService {
  read(): { treeWidth: number; scope: ChangeScope; options: ChangeViewOptions; workspaceOpenTarget?: string; fileOpenTarget?: string };
  writeWorkspaceOpenTarget(id: string): void;
  writeFileOpenTarget(id: string): void;
  writeTreeWidth(width: number): void;
  writeScope(scope: ChangeScope): void;
  writeOptions(options: ChangeViewOptions): void;
}
export const workbenchPreferencesService: WorkbenchPreferencesService = {
  read() {
    let options: unknown;
    try {
      options = JSON.parse(
        localStorage.getItem("ftai.change-view-options") ?? "null",
      );
    } catch {
      options = null;
    }
    const scope = localStorage.getItem("ftai.change-sidebar-scope");
    return {
      treeWidth: Math.max(
        150,
        Math.min(
          480,
          Number(localStorage.getItem("ftai.file-tree-width")) || 240,
        ),
      ),
      scope: CHANGE_SCOPE_OPTIONS.some((item) => item.id === scope)
        ? (scope as ChangeScope)
        : localStorage.getItem("ftai.change-sidebar-mode") === "git"
          ? "unstaged"
          : "lastTurn",
      options: normalizeChangeViewOptions(options),
      workspaceOpenTarget: localStorage.getItem("ftai.workspace-open-target") ?? "",
      fileOpenTarget: localStorage.getItem("ftai.file-open-target") ?? "",
    };
  },
  writeWorkspaceOpenTarget(id) { localStorage.setItem("ftai.workspace-open-target", id); },
  writeFileOpenTarget(id) { localStorage.setItem("ftai.file-open-target", id); },
  writeTreeWidth(width) {
    localStorage.setItem("ftai.file-tree-width", String(width));
  },
  writeScope(scope) {
    localStorage.setItem("ftai.change-sidebar-scope", scope);
  },
  writeOptions(options) {
    localStorage.setItem("ftai.change-view-options", JSON.stringify(options));
  },
};
