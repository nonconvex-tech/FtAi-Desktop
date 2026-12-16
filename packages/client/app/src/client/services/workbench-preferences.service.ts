import {
  normalizeChangeViewOptions,
  type ChangeViewOptions,
} from "@/lib/change-view-options";
import { normalizeChangeScope, type ChangeScope } from "@/lib/change-scope";

/** 延续旧版写下的本机显示偏好；不改变宿主存储、键名和快照格式。 */
export interface WorkbenchPreferencesService {
  read(): { treeWidth: number; scope: ChangeScope; options: ChangeViewOptions; workspaceOpenTarget: string; fileOpenTarget: string };
  writeWorkspaceOpenTarget(id: string): void;
  writeFileOpenTarget(id: string): void;
  writeTreeWidth(width: number): void;
  writeScope(scope: ChangeScope): void;
  writeOptions(options: ChangeViewOptions): void;
}

const KEY_OPTIONS = "ftai.change-view-options";
const KEY_SCOPE = "ftai.change-sidebar-scope";
const KEY_TREE_WIDTH = "ftai.file-tree-width";
const KEY_WORKSPACE_OPEN_TARGET = "ftai.workspace-open-target";
const KEY_FILE_OPEN_TARGET = "ftai.file-open-target";
const TREE_WIDTH_MIN = 150;
const TREE_WIDTH_MAX = 480;
const TREE_WIDTH_DEFAULT = 240;

export const workbenchPreferencesService: WorkbenchPreferencesService = {
  read() {
    let options: unknown;
    try {
      options = JSON.parse(
        localStorage.getItem(KEY_OPTIONS) ?? "null",
      );
    } catch {
      options = null;
    }
    const scope = localStorage.getItem(KEY_SCOPE);
    return {
      treeWidth: Math.max(
        TREE_WIDTH_MIN,
        Math.min(
          TREE_WIDTH_MAX,
          Number(localStorage.getItem(KEY_TREE_WIDTH)) || TREE_WIDTH_DEFAULT,
        ),
      ),
      scope: normalizeChangeScope(scope),
      options: normalizeChangeViewOptions(options),
      workspaceOpenTarget: localStorage.getItem(KEY_WORKSPACE_OPEN_TARGET) ?? "",
      fileOpenTarget: localStorage.getItem(KEY_FILE_OPEN_TARGET) ?? "",
    };
  },
  writeWorkspaceOpenTarget(id) { localStorage.setItem(KEY_WORKSPACE_OPEN_TARGET, id); },
  writeFileOpenTarget(id) { localStorage.setItem(KEY_FILE_OPEN_TARGET, id); },
  writeTreeWidth(width) {
    localStorage.setItem(KEY_TREE_WIDTH, String(width));
  },
  writeScope(scope) {
    localStorage.setItem(KEY_SCOPE, scope);
  },
  writeOptions(options) {
    localStorage.setItem(KEY_OPTIONS, JSON.stringify(options));
  },
};
