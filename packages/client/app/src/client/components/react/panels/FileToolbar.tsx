import { useRef, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  IconCopy,
  IconDots,
  IconFolderOpen,
  IconLayoutSidebar,
  IconLayoutSidebarRight,
  IconLineHeight,
  IconRefresh,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFileActions } from "@/composables/react/useFileActions";
import { resolveTreeSidebarSide, type TreeSidebarPosition } from "@/lib/change-view-options";
import { revealInFileManagerKey } from "@/lib/reveal-label";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/DropdownMenu";
import { IconButton } from "../ui/IconButton";
import { Toolbar, ToolbarActions, ToolbarContent } from "../ui/Toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { OpenWithSubmenu } from "./OpenWithMenu";

const POSITION_CHOICES: { value: TreeSidebarPosition; labelKey: string }[] = [
  { value: "auto", labelKey: "sidePanel.fileTree.positionAuto" },
  { value: "left", labelKey: "sidePanel.fileTree.positionLeft" },
  { value: "right", labelKey: "sidePanel.fileTree.positionRight" },
];

/** 文件标签的工具栏，横贯内容区与文件树：左侧是文件名，右侧是操作。 */
export function FileToolbar({ title, actions }: { title: ReactNode; actions: ReactNode }) {
  return (
    <Toolbar as="header" size="panel" className="col-span-full">
      <ToolbarContent>
        <div
          data-file-breadcrumbs
          className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs"
        >
          {title}
        </div>
      </ToolbarContent>
      <ToolbarActions>{actions}</ToolbarActions>
    </Toolbar>
  );
}

/** `···` 菜单。`target` 是路径类操作的对象，可能是在树里点中的文件夹；其余几项只有当前文件支持时才传。 */
export function FileOptionsMenu({
  target,
  hasTree,
  onGoToLine,
  onCopyText,
  onRefresh,
}: {
  target: string;
  hasTree: boolean;
  onGoToLine?(): void;
  onCopyText?(): void;
  onRefresh?(): void;
}) {
  const { t } = useCoreMessages(),
    { copyPath, reveal } = useFileActions(),
    // 「跳转到行」会聚焦编辑器里的输入框，这时菜单收起不能把焦点抢回按钮
    keepFocus = useRef(false);
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <IconButton aria-label={t("sidePanel.file.options")}>
              <IconDots aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t("sidePanel.file.options")}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={4}
        className="w-52"
        onCloseAutoFocus={(event) => {
          if (!keepFocus.current) return;
          event.preventDefault();
          keepFocus.current = false;
        }}
      >
        {onGoToLine && (
          <DropdownMenuItem
            onSelect={() => {
              keepFocus.current = true;
              onGoToLine();
            }}
          >
            <IconLineHeight aria-hidden="true" />
            <span>{t("sidePanel.file.goToLine")}</span>
            <span className="ml-auto text-xs text-muted-foreground">⌃G</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => void copyPath(target)}>
          <IconCopy aria-hidden="true" />
          {t("sidePanel.file.copyPath")}
        </DropdownMenuItem>
        {onCopyText && (
          <DropdownMenuItem onSelect={onCopyText}>
            <IconCopy aria-hidden="true" />
            {t("sidePanel.file.copyContents")}
          </DropdownMenuItem>
        )}
        {onRefresh && (
          <DropdownMenuItem onSelect={onRefresh}>
            <IconRefresh aria-hidden="true" />
            {t("sidePanel.file.refresh")}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <OpenWithSubmenu path={target} />
        <DropdownMenuItem onSelect={() => void reveal(target)}>
          <IconFolderOpen aria-hidden="true" />
          {t(revealInFileManagerKey())}
        </DropdownMenuItem>
        {hasTree && (
          <>
            <DropdownMenuSeparator />
            <TreePositionSubmenu />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TreePositionSubmenu() {
  const workbench = useApplication().workbench!,
    { t } = useCoreMessages(),
    options = useStore(workbench.store, (s) => s.options),
    Icon =
      resolveTreeSidebarSide(options.fileTreePosition) === "left"
        ? IconLayoutSidebar
        : IconLayoutSidebarRight;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <Icon aria-hidden="true" />
        {t("sidePanel.fileTree.position")}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-36">
        <DropdownMenuRadioGroup
          value={options.fileTreePosition}
          onValueChange={(value) =>
            workbench.setOptions({ ...options, fileTreePosition: value as TreeSidebarPosition })
          }
        >
          {POSITION_CHOICES.map((choice) => (
            <DropdownMenuRadioItem key={choice.value} value={choice.value}>
              {t(choice.labelKey)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
