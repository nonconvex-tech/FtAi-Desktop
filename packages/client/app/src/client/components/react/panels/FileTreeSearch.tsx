import { forwardRef } from "react";
import { IconSearch, IconX } from "@tabler/icons-react";
import type { TreeSearch } from "@/stores/react/file-tree";
import type {
  WorkspaceContentSearchFile,
  WorkspaceSearchHit,
} from "@/services/workspace-files.service";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { cn } from "@/lib/utils";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { LoadingRow } from "../ui/LoadingRow";
import { Placeholder } from "../ui/Placeholder";
import { Spinner } from "../ui/Spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { FileTypeIcon } from "./FileTypeIcon";
import { TreeRow } from "./TreeRow";

/** 单一静默搜索框（对齐 Claude Desktop："Filter, or ? to search in files"）。 */
export const FileTreeSearchBox = forwardRef<
  HTMLInputElement,
  {
    value: string;
    busy: boolean;
    /** 搜内容时才有的「区分大小写」；按文件名筛选时为 null。 */
    caseSensitive: boolean | null;
    onChange(value: string): void;
    onCaseSensitiveChange(value: boolean): void;
  }
>(function FileTreeSearchBox({ value, busy, caseSensitive, onChange, onCaseSensitiveChange }, ref) {
  const { t } = useCoreMessages();
  return (
    <div className="shrink-0 px-2 pb-1.5 pt-2">
      <div className="relative">
        <span className="pointer-events-none absolute left-2.5 top-1/2 flex -translate-y-1/2 text-muted-foreground">
          {busy ? <Spinner /> : <IconSearch className="size-3.5" />}
        </span>
        <Input
          ref={ref}
          size="sm"
          type="text"
          value={value}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && value) {
              event.preventDefault();
              onChange("");
            }
          }}
          placeholder={t("sidePanel.fileTree.filterOrSearchContent")}
          aria-label={t("sidePanel.fileTree.filter")}
          className={cn("pl-8", value && "pr-14")}
        />
        <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
          {caseSensitive !== null && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={caseSensitive ? "secondary" : "ghost"}
                  size="xs"
                  aria-pressed={caseSensitive}
                  aria-label={t("sidePanel.fileTree.caseSensitive")}
                  className="px-1 font-mono"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onCaseSensitiveChange(!caseSensitive)}
                >
                  Aa
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("sidePanel.fileTree.caseSensitive")}</TooltipContent>
            </Tooltip>
          )}
          {value && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("sidePanel.browser.find.close")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChange("")}
            >
              <IconX />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
});

type OnSelect = (path: string, line?: number) => void;

/** 搜索结果，替代树显示。`search` 为空表示刚输入、还没开始搜。 */
export function FileTreeResults({ search, onSelect }: { search: TreeSearch | null; onSelect: OnSelect }) {
  const { t } = useCoreMessages();
  if (!search || search.status === "searching")
    return <LoadingRow label={t("sidePanel.fileTree.searching")} />;
  if (search.status === "failed")
    return (
      <Placeholder plain tone="destructive">
        {t("sidePanel.fileTree.searchFailed")}
      </Placeholder>
    );
  if (!search.names.length && !search.files.length)
    return (
      <Placeholder plain>
        {t(search.content ? "sidePanel.fileTree.noContentResults" : "sidePanel.fileTree.noResults")}
      </Placeholder>
    );
  return search.content ? (
    <div className="space-y-1">
      {search.files.map((file) => (
        <ContentHits key={file.fullPath} file={file} onSelect={onSelect} />
      ))}
    </div>
  ) : (
    <div>
      {search.names.map((hit) => (
        <TreeRow
          key={hit.fullPath}
          role="treeitem"
          data-row-tooltip={hit.path}
          onClick={() => onSelect(hit.fullPath)}
        >
          <FileTypeIcon name={hit.fileName} />
          <span className="min-w-0 truncate">
            {hitSegments(hit).map((segment, index) => (
              <span
                key={index}
                className={
                  segment.matched ? "font-medium text-foreground" : "text-muted-foreground"
                }
              >
                {segment.text}
              </span>
            ))}
          </span>
        </TreeRow>
      ))}
    </div>
  );
}

/** 一个文件里命中的代码行。 */
function ContentHits({ file, onSelect }: { file: WorkspaceContentSearchFile; onSelect: OnSelect }) {
  return (
    <div>
      <TreeRow
        data-row-tooltip={file.path}
        onClick={() => onSelect(file.fullPath, file.matches[0]?.line)}
      >
        <FileTypeIcon name={file.fileName} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{file.fileName}</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">{file.matches.length}</span>
      </TreeRow>
      {file.matches.map(({ line, column, preview, matchStart, matchLength }, index) => (
        <TreeRow
          key={`${line}:${column}:${index}`}
          dense
          role="treeitem"
          onClick={() => onSelect(file.fullPath, line)}
        >
          <span className="shrink-0 tabular-nums text-tertiary">:{line}</span>
          <span className="min-w-0 truncate">
            {preview.slice(0, matchStart)}
            <mark className="rounded-xs bg-warning/35 text-foreground">
              {preview.slice(matchStart, matchStart + matchLength)}
            </mark>
            {preview.slice(matchStart + matchLength)}
          </span>
        </TreeRow>
      ))}
    </div>
  );
}

/** 把相对路径按命中下标拆成连续的命中/未命中片段，逐段着色。 */
function hitSegments(hit: WorkspaceSearchHit) {
  const matched = new Set(hit.indices),
    segments: { text: string; matched: boolean }[] = [];
  for (let index = 0; index < hit.path.length; index += 1) {
    const current = matched.has(index),
      last = segments[segments.length - 1];
    if (last && last.matched === current) last.text += hit.path[index];
    else segments.push({ text: hit.path[index]!, matched: current });
  }
  return segments;
}
