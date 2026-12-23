import { memo, useCallback, useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconFolderOpen, IconLayoutSidebar, IconLayoutSidebarRight } from "@tabler/icons-react";
import type { PanelTab } from "@/stores/react/panels";
import { useActivated } from "@/composables/react/useActivated";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useShell } from "@/composables/react/useShell";
import { resolveTreeSidebarSide } from "@/lib/change-view-options";
import { normalizeAbsolutePath } from "@/lib/path-display";
import { resolveSessionWorkspace } from "@/lib/workspace";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { FileTreeSidebar } from "./FileTreeSidebar";
import { FileOptionsMenu, FileToolbar } from "./FileToolbar";
import { FileView } from "./FileView";

/** 文件树的条目一律是 '/' 写法；会话目录与对话里点开的文件在 Windows 上带反斜杠，交给文件树前先统一，否则定位和选中对不上。 */
function treePath(path: string) {
  return normalizeAbsolutePath(path) ?? path;
}

/** 文件标签：当前文件（工具栏加内容）按文件重建，文件树跟着工作区、换文件时不动。 */
export const FilePanel = memo(function FilePanel({
  tab,
  visible,
}: {
  tab: Extract<PanelTab, { kind: "file" }>;
  visible: boolean;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    activated = useActivated(visible);
  // 只订阅工作区 cwd 字符串，避免 AI 流式输出每次替换 session 对象时重渲染整个文件面板与源码视图。
  const cwd = useStore(
    app.workspace.store,
    (s) => resolveSessionWorkspace(s.sessions.get(tab.ownerId), [...s.projects]).cwd,
  );
  // 对齐 Claude Desktop：文件目录树默认收起，默认停靠在贴近窗口边缘的右侧（可配置自动/左/右）。
  const treeOpen = useStore(panels.store, () => panels.find(tab.id)?.scope.treeOpen ?? false);
  const treeSide = useStore(app.workbench!.store, (s) =>
    resolveTreeSidebarSide(s.options.fileTreePosition),
  );

  // 在树里点中的文件夹，复制路径、打开方式等改为针对它；它只对当时那个文件有效，换了文件就作废。
  const [picked, setPicked] = useState({ file: tab.path, folder: "" }),
    folder = picked.file === tab.path ? picked.folder : "",
    target = folder || tab.path;
  const pickFolder = useCallback(
    (folder: string) => setPicked({ file: tab.path, folder }),
    [tab.path],
  );
  const selectFile = useCallback(
    (path: string, line?: number) => {
      pickFolder("");
      panels.updateFile(tab.id, path, line);
    },
    [panels, tab.id, pickFolder],
  );

  // 只展开不收起：已展开时保持不变。
  const openTree = useCallback(() => {
    const scope = panels.find(tab.id);
    if (!scope?.scope.treeOpen) panels.toggleTree(scope?.key);
  }, [panels, tab.id]);

  // ⇧⌘F / Ctrl+Shift+F：打开文件树并聚焦搜索框，预填 `?` 进入全文搜索（对齐 Claude Desktop）
  const [searchRequest, setSearchRequest] = useState({ prefix: "", seq: 0 });
  useEffect(() => {
    if (!visible || !cwd) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        openTree();
        setSearchRequest((prev) => ({ prefix: "?", seq: prev.seq + 1 }));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, cwd, openTree]);

  if (!activated) return null;

  const TreeIcon = treeSide === "left" ? IconLayoutSidebar : IconLayoutSidebarRight,
    treeLabel = t(treeOpen ? "sidePanel.fileTree.close" : "sidePanel.fileTree.open");
  const treeToggle = cwd && (
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton
          aria-pressed={treeOpen}
          aria-label={treeLabel}
          onClick={() => panels.toggleTree(panels.find(tab.id)?.key)}
        >
          <TreeIcon />
        </IconButton>
      </TooltipTrigger>
      <TooltipContent side="bottom">{treeLabel}</TooltipContent>
    </Tooltip>
  );

  return (
    // 工具栏通栏，内容居中，文件树停在左列或右列；三者平级，换文件只重建前两个。Tab 键按看到的顺序走。
    <section
      data-resource-session={tab.ownerId}
      data-file-panel={tab.id}
      className="grid min-h-0 min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[auto_minmax(0,1fr)] [reading-flow:grid-rows]"
    >
      {tab.path ? (
        <FileView
          key={tab.path}
          tab={tab}
          visible={visible}
          cwd={cwd}
          target={target}
          treeToggle={treeToggle}
          onShowInTree={openTree}
        />
      ) : (
        <>
          <FileToolbar
            title={<span className="shrink-0 font-medium text-foreground">/</span>}
            actions={
              <>
                {target && <FileOptionsMenu target={target} hasTree={!!cwd} />}
                {treeToggle}
              </>
            }
          />
          <EmptyState
            fill
            className="col-start-2 row-start-2"
            icon={<IconFolderOpen />}
            title={t("sidePanel.file.emptyTitle")}
            description={t("sidePanel.file.emptyHint")}
          />
        </>
      )}
      {cwd && (
        <FileTreeSidebar
          key={cwd}
          cwd={treePath(cwd)}
          open={treeOpen}
          position={treeSide}
          selected={treePath(tab.path)}
          highlight={folder || treePath(tab.path)}
          visible={visible}
          searchRequest={searchRequest}
          onSelect={selectFile}
          onPickFolder={pickFolder}
        />
      )}
    </section>
  );
});
