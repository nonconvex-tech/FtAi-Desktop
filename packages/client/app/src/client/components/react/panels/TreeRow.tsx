import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { IconChevronRight, IconFolder, IconFolderOpen } from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { FileTypeIcon } from "./FileTypeIcon";

/** 树行左缩进：depth 从 0 起，每级 12px；目录箭头与文件行的空槽共用同一起点。 */
export const treeIndent = (depth: number) => 6 + depth * 12;

/**
 * 文件树、更改树、搜索结果与文件清单共用的行：占满容器宽度，左右外边距由容器给。
 * 悬停浅一档、选中深一档，与侧栏一致。depth 给出树里的层级；平铺的列表不传。
 * dense 是搜索命中的代码行，矮一档、等宽字，文字与上方的文件名对齐。
 */
export const TreeRow = forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<"button">, "className" | "style"> & {
    depth?: number;
    selected?: boolean;
    dense?: boolean;
  }
>(function TreeRow({ depth, selected = false, dense = false, ...props }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      {...props}
      style={depth === undefined ? undefined : { paddingLeft: treeIndent(depth) }}
      className={cn(
        "focus-ring flex w-full min-w-0 items-center gap-1.5 pr-2 text-left text-xs",
        dense ? "h-5.5 rounded-md pl-7 font-mono" : "h-7 rounded-lg pl-2",
        selected
          ? "bg-sidebar-row-fill-strong font-medium text-foreground"
          : "text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground",
      )}
    />
  );
});

/** 折叠组、目录与文件头共用的展开箭头。 */
export function ExpandChevron({ expanded }: { expanded: boolean }) {
  return (
    <IconChevronRight
      className={cn("size-3 shrink-0 text-tertiary transition-transform", expanded && "rotate-90")}
    />
  );
}

/** 树里目录行的行首：箭头与文件夹图标。 */
export function FolderMark({ expanded }: { expanded: boolean }) {
  const Folder = expanded ? IconFolderOpen : IconFolder;
  return (
    <>
      <ExpandChevron expanded={expanded} />
      <Folder className="size-3.5 shrink-0 text-muted-foreground" />
    </>
  );
}

/** 树里文件行的行首：空出箭头的位置，再放类型图标，与同级目录对齐。 */
export function FileMark({ name }: { name: string }) {
  return (
    <>
      <span className="size-3 shrink-0" />
      <FileTypeIcon name={name} />
    </>
  );
}

/** 文件名拆成主体与扩展名：主体尾部省略，扩展名（文件类型）始终可见。 */
export function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf("."),
    stem = dot <= 0 ? name : name.slice(0, dot),
    suffix = dot <= 0 ? "" : name.slice(dot);
  return (
    <span className="flex min-w-0">
      <span className="truncate">{stem}</span>
      {suffix && <span className="shrink-0">{suffix}</span>}
    </span>
  );
}
