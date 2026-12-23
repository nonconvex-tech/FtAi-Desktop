import { useEffect, useMemo, useState, type RefObject } from "react";
import { useStore } from "zustand";
import { IconCheck, IconCopy, IconFolder, IconFolderOpen } from "@tabler/icons-react";
import { shownText, type OpenFile } from "@/stores/react/open-files";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFileActions } from "@/composables/react/useFileActions";
import {
  displayFileName,
  displayFilePath,
  isFilePathOutsideRoots,
} from "@/lib/path-display";
import { revealInFileManagerKey } from "@/lib/reveal-label";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../ui/HoverCard";
import type { CodeEditorHandle } from "./CodeEditor";
import { FileTypeIcon } from "./FileTypeIcon";
import { formatFileSize } from "./MediaPreview";

/** 面包屑：工作区内从工作区目录名开始，工作区外展示完整路径；最后一段是文件名。 */
function fileBreadcrumbs(path: string, cwd?: string) {
  const normalized = path.replace(/\\/g, "/"),
    root = cwd?.trim(),
    outside = !root || isFilePathOutsideRoots(normalized, { cwd: root }),
    segments = outside
      ? normalized.split("/").filter(Boolean)
      : [
          displayFileName(root),
          ...displayFilePath(normalized, { cwd: root }).split("/").filter(Boolean),
        ];
  const fileName = segments.pop() ?? normalized;
  return { directories: segments, fileName };
}

const FORMAT_LABELS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  jsx: "JSX",
  json: "JSON",
  md: "Markdown",
  mdx: "MDX",
  css: "CSS",
  scss: "SCSS",
  html: "HTML",
  py: "Python",
  rs: "Rust",
  yml: "YAML",
  yaml: "YAML",
  toml: "TOML",
  sql: "SQL",
  sh: "Shell",
  csv: "CSV",
  tsv: "TSV",
};

/** 根据扩展名给出易读语言/格式标签。 */
function formatLabelForPath(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "",
    dot = name.lastIndexOf(".");
  if (dot <= 0) return "UTF-8";
  const ext = name.slice(dot + 1).toLowerCase();
  return FORMAT_LABELS[ext] ?? ext.toUpperCase();
}

interface FileInfoProps {
  file: OpenFile;
  path: string;
  cwd?: string;
  /** 正在编辑；预览和只读内容没有保存方式。 */
  editing: boolean;
  editor: RefObject<CodeEditorHandle>;
  onShowInTree(): void;
}

/** 工具栏里的文件名；悬停展示元信息与路径操作。 */
export function FileInfo(props: FileInfoProps) {
  const crumbs = fileBreadcrumbs(props.path, props.cwd);
  return (
    <HoverCard openDelay={220} closeDelay={120}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          data-file-breadcrumb-content
          className="focus-ring inline-flex min-w-0 max-w-full cursor-default items-center rounded-md px-1.5 py-0.5 hover:bg-sidebar-row-fill"
        >
          {/* 空间不足时只截断目录段，文件名始终完整保留 */}
          {crumbs.directories.length > 0 && (
            <span className="min-w-0 truncate text-muted-foreground">
              {crumbs.directories.map((segment, index) => (
                <span key={index + ":" + segment}>
                  {index > 0 && <span className="mx-1 text-tertiary">›</span>}
                  {segment}
                </span>
              ))}
              <span className="mx-1 text-tertiary">›</span>
            </span>
          )}
          <span className="shrink-0 font-medium text-foreground">{crumbs.fileName}</span>
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        align="start"
        side="bottom"
        sideOffset={6}
        collisionPadding={8}
        className="w-72 space-y-2.5 p-3 text-xs"
      >
        <FileInfoCard {...props} name={crumbs.fileName} />
      </HoverCardContent>
    </HoverCard>
  );
}

/** 卡片内容，展开时才挂载：行数与光标位置取展开那一刻的。 */
function FileInfoCard({
  file,
  path,
  name,
  cwd,
  editing,
  editor,
  onShowInTree,
}: FileInfoProps & { name: string }) {
  const { t, n } = useCoreMessages(),
    { copyPath, reveal } = useFileActions(),
    snapshot = useStore(file.store, (s) => s.snapshot),
    manualSave = useStore(file.store, (s) => s.manualSave),
    [cursor] = useState(() => editor.current?.cursor() ?? null),
    [copied, setCopied] = useState(false);
  const lineCount = useMemo(
    () => shownText({ ...file.store.getState(), snapshot })?.split("\n").length ?? null,
    [file, snapshot],
  );
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileTypeIcon name={name} />
          <span className="truncate font-medium text-foreground">{name}</span>
        </div>
        {editing && (
          <Badge tone={manualSave ? "warning" : "success"}>
            {t(manualSave ? "sidePanel.file.manualSaveMode" : "sidePanel.file.autoSaveEnabled")}
          </Badge>
        )}
      </div>
      <p className="text-selectable break-all rounded bg-muted/50 px-2 py-1 font-mono text-xs text-muted-foreground">
        {path}
      </p>
      {snapshot?.exists && snapshot.isFile && (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
          <div className="flex items-center justify-between gap-1">
            <dt className="text-muted-foreground">{t("sidePanel.file.infoSize")}</dt>
            <dd className="tabular-nums text-foreground">
              {formatFileSize(snapshot.sizeBytes, n)}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-1">
            <dt className="text-muted-foreground">{t("sidePanel.file.infoFormat")}</dt>
            <dd className="text-foreground">{formatLabelForPath(path)}</dd>
          </div>
          {lineCount !== null && (
            <div className="flex items-center justify-between gap-1">
              <dt className="text-muted-foreground">{t("sidePanel.file.infoPosition")}</dt>
              <dd className="tabular-nums text-foreground">
                {cursor
                  ? t("sidePanel.file.infoLineCol", { line: n(cursor.line), col: n(cursor.col) })
                  : t("sidePanel.file.infoLines", { count: n(lineCount) })}
              </dd>
            </div>
          )}
          {cursor && lineCount !== null && (
            <div className="flex items-center justify-between gap-1">
              <dt className="text-muted-foreground">
                {t("sidePanel.file.infoLines", { count: n(lineCount) })}
              </dt>
              <dd className="text-muted-foreground">
                {(snapshot.textEncoding ?? "utf-8").toUpperCase()}
              </dd>
            </div>
          )}
        </dl>
      )}
      <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
        <Button variant="ghost" size="xs" onClick={() => void copyPath(path).then(setCopied)}>
          {copied ? <IconCheck className="text-success" /> : <IconCopy />}
          {t(copied ? "sidePanel.file.pathCopied" : "sidePanel.file.copyPath")}
        </Button>
        {cwd && (
          <Button variant="ghost" size="xs" onClick={onShowInTree}>
            <IconFolder />
            {t("sidePanel.file.showInFileTree")}
          </Button>
        )}
        <Button variant="ghost" size="xs" onClick={() => void reveal(path)}>
          <IconFolderOpen />
          {t(revealInFileManagerKey())}
        </Button>
      </div>
    </>
  );
}
