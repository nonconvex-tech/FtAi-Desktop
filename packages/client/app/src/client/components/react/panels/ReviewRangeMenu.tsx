import { useCallback, useEffect, useRef, useState } from "react";
import { IconChevronDown } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import type { ChangeScope, ReviewSelection } from "@/lib/change-scope";
import { formatRelativeTime } from "@/lib/relative-time";
import type { GitComparisonOptions } from "@/services/git.service";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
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
import { LoadingRow } from "../ui/LoadingRow";
import { Placeholder } from "../ui/Placeholder";
import { SearchInput } from "../ui/SearchInput";

/** 仓库里可以对比的分支与提交。首次看见面板时读一次，打开菜单时重读；重读失败时保留上次的。 */
export function useComparisonOptions(cwd: string, enabled: boolean) {
  const workbench = useApplication().workbench!,
    [state, setState] = useState({
      cwd,
      value: null as GitComparisonOptions | null,
      loading: false,
      failed: false,
    }),
    request = useRef(0),
    loadedFor = useRef<string>();
  const load = useCallback(async () => {
    const id = ++request.current;
    loadedFor.current = cwd;
    setState((s) => ({ cwd, value: s.cwd === cwd ? s.value : null, loading: true, failed: false }));
    const value = await workbench.comparisonOptions(cwd);
    if (id === request.current)
      setState((s) => ({ cwd, value: value ?? s.value, loading: false, failed: !value }));
  }, [workbench, cwd]);
  useEffect(() => {
    if (enabled && loadedFor.current !== cwd) void load();
  }, [enabled, cwd, load]);
  const current = state.cwd === cwd;
  return {
    value: current ? state.value : null,
    loading: current && state.loading,
    failed: current && state.failed,
    load,
  };
}
export type ComparisonOptions = ReturnType<typeof useComparisonOptions>;

/** 「所有更改」对比的分支：用户选的，否则是宿主实际用的默认分支；读到之前先按仓库信息显示。 */
export function comparisonBase(
  selection: ReviewSelection,
  scope: ChangeScope,
  resolvedReference: string,
  options: GitComparisonOptions | null,
) {
  return (
    selection.branch ||
    (scope === "branch" ? resolvedReference : "") ||
    options?.defaultBranch ||
    "main"
  );
}

/** 顶栏的对比范围：胶囊显示当前范围，菜单里换范围、选提交与对比的分支。 */
export function ReviewRangeMenu({
  scope,
  selection,
  project,
  resolvedReference,
  options,
  onSelect,
}: {
  /** 实际在看的范围；不在项目里、仓库没有分支时与 `selection` 不同。 */
  scope: ChangeScope;
  selection: ReviewSelection;
  project: boolean;
  resolvedReference: string;
  options: ComparisonOptions;
  onSelect(change: Partial<ReviewSelection> & Pick<ReviewSelection, "scope">): void;
}) {
  const messages = useCoreMessages(),
    { t } = messages,
    [search, setSearch] = useState("");
  const base = comparisonBase(selection, scope, resolvedReference, options.value),
    commits = options.value?.commits ?? [],
    keyword = search.trim().toLocaleLowerCase(),
    branches = (options.value?.branches ?? []).filter((branch) =>
      branch.toLocaleLowerCase().includes(keyword),
    ),
    picked = selection.commit ? commits.find(({ id }) => id === selection.commit) : commits[0],
    label =
      scope === "lastTurn"
        ? t("changes.scope.lastTurn")
        : scope === "commit"
          ? picked?.shortId || resolvedReference || t("changes.scope.commit")
          : `${scope === "branch" ? base : "HEAD"} → ${t("changes.compare.workingTree")}`;
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) return;
        setSearch("");
        if (project) void options.load();
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="max-w-52 min-w-0 shrink">
          <span className="min-w-0 truncate">{label}</span>
          <IconChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" sideOffset={4} className="w-60">
        <DropdownMenuRadioGroup value={scope}>
          <DropdownMenuRadioItem
            value="branch"
            disabled={!project}
            onSelect={() => onSelect({ scope: "branch" })}
          >
            <span className="font-medium">{t("changes.scope.all")}</span>
            <span className="ml-auto truncate text-xs text-muted-foreground">
              {t("changes.compare.vsBase", { base })}
            </span>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem
            value="uncommitted"
            disabled={!project}
            onSelect={() => onSelect({ scope: "uncommitted" })}
          >
            <span>{t("changes.scope.uncommitted")}</span>
            <span className="ml-auto text-xs text-muted-foreground">
              {t("changes.compare.uncommittedHint")}
            </span>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="lastTurn" onSelect={() => onSelect({ scope: "lastTurn" })}>
            {t("changes.scope.lastTurn")}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={!project}>
            {t("changes.scope.commit")}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-80">
            {options.loading && !options.value ? (
              <LoadingRow label={t("changes.git.loadingReferences")} />
            ) : options.failed && !options.value ? (
              <Placeholder plain>{t("changes.git.referencesLoadFailed")}</Placeholder>
            ) : commits.length ? (
              commits.map((commit) => (
                <DropdownMenuItem
                  key={commit.id}
                  className="gap-3"
                  onSelect={() => onSelect({ scope: "commit", commit: commit.id })}
                >
                  <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatRelativeTime(commit.authoredAt * 1_000, messages.locale())}
                  </span>
                </DropdownMenuItem>
              ))
            ) : (
              <Placeholder plain>{t("changes.git.noCommits")}</Placeholder>
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={!project}>
            <span className="flex-1">{t("changes.compare.compareAgainst")}</span>
            <span className="max-w-28 truncate text-xs text-muted-foreground">{base}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-64">
            <SearchInput
              value={search}
              onValueChange={setSearch}
              aria-label={t("changes.git.searchBranches")}
              placeholder={t("changes.git.searchBranches")}
              containerClassName="mb-1.5"
              onKeyDown={(event) => event.stopPropagation()}
            />
            <div className="max-h-60 overflow-y-auto">
              {options.loading && !options.value ? (
                <LoadingRow label={t("changes.git.loadingReferences")} className="px-3 py-4" />
              ) : branches.length ? (
                <DropdownMenuRadioGroup value={base}>
                  {branches.map((branch) => (
                    <DropdownMenuRadioItem
                      key={branch}
                      value={branch}
                      onSelect={() => onSelect({ scope: "branch", branch })}
                    >
                      <span className="min-w-0 flex-1 truncate">{branch}</span>
                      {branch === options.value?.defaultBranch && (
                        <Badge>{t("changes.compare.defaultBadge")}</Badge>
                      )}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              ) : (
                <Placeholder plain>{t("changes.git.noMatchingBranches")}</Placeholder>
              )}
            </div>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
