import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconAppWindow } from "@tabler/icons-react";
import { prefersNativeOpenTarget } from "@shared/local-media";
import { WorkspaceOpenError } from "@/services/workspace-launcher.service";
import type { ReactWorkbench } from "@/stores/react/workbench";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { resolveOpenTarget } from "@/lib/open-target";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  MENU_ACTION_DELAY_MS,
} from "../ui/DropdownMenu";

type OpenTarget = Awaited<
  ReturnType<ReactWorkbench["services"]["launcher"]["targets"]>
>[number];

/** 系统里能打开这个文件的应用；`wanted` 时才查询，默认选上次用的那个。 */
function useOpenTargets(path: string, wanted: boolean) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    workbench = app.workbench!,
    preferred = useStore(workbench.store, (state) => state.fileOpenTarget),
    [targets, setTargets] = useState<readonly OpenTarget[] | "loading" | "failed">("loading"),
    [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    setTargets("loading");
    void workbench.services.launcher.targets(path).then(
      (value) => {
        if (active) setTargets(value);
      },
      () => {
        if (active) setTargets("failed");
      },
    );
    return () => {
      active = false;
    };
  }, [workbench, path, wanted, attempt]);

  function open(target: OpenTarget) {
    // 图片、文档、压缩包用系统应用打开，不该改掉代码文件的默认应用
    if (!prefersNativeOpenTarget(path)) workbench.selectOpenTarget("file", target.id);
    // 菜单先收起再切到别的应用，避免两边争抢焦点
    setTimeout(() => {
      void workbench.services.launcher.file(path, target.id).then(
        () =>
          app.foundation.notices.showNotice(
            "success",
            t("workspaceOpen.opened", { target: target.label }),
          ),
        (error) =>
          app.foundation.notices.showNotice(
            "error",
            t(
              "workspaceOpen.errors." +
                (error instanceof WorkspaceOpenError ? error.code : "openFailed"),
            ),
          ),
      );
    }, MENU_ACTION_DELAY_MS);
  }

  return {
    targets,
    selected: typeof targets === "string" ? null : resolveOpenTarget(targets, preferred),
    open,
    retry: () => setAttempt((value) => value + 1),
  };
}

/** 「在 {应用} 中打开」：直接用默认应用；查询中或没有可用应用时禁用。 */
export function OpenInDefaultItem({ path }: { path: string }) {
  const { t } = useCoreMessages(),
    { selected, open } = useOpenTargets(path, true);
  return (
    <DropdownMenuItem disabled={!selected} onSelect={() => selected && open(selected)}>
      {selected
        ? t("workspaceOpen.openWith", { target: selected.label })
        : t("sidePanel.tabMenu.file.openInDefault")}
    </DropdownMenuItem>
  );
}

/** 「打开方式」子菜单：展开时才查询可用应用。 */
export function OpenWithSubmenu({ path }: { path: string }) {
  const { t } = useCoreMessages(),
    [expanded, setExpanded] = useState(false),
    { targets, selected, open, retry } = useOpenTargets(path, expanded);
  return (
    <DropdownMenuSub open={expanded} onOpenChange={setExpanded}>
      <DropdownMenuSubTrigger>
        <IconAppWindow aria-hidden="true" />
        {t("sidePanel.tabMenu.file.openWith")}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-44">
        {targets === "loading" ? (
          <DropdownMenuItem disabled>{t("workspaceOpen.loading")}</DropdownMenuItem>
        ) : targets === "failed" ? (
          <DropdownMenuItem
            onSelect={(event) => {
              event.preventDefault();
              retry();
            }}
          >
            {t("workspaceOpen.loadFailed")}
          </DropdownMenuItem>
        ) : !targets.length ? (
          <DropdownMenuItem disabled>{t("workspaceOpen.empty")}</DropdownMenuItem>
        ) : (
          <DropdownMenuRadioGroup value={selected?.id ?? ""}>
            {targets.map((target) => (
              <DropdownMenuRadioItem
                key={target.id}
                value={target.id}
                onSelect={() => open(target)}
              >
                {target.icon && (
                  <img
                    src={target.icon}
                    alt=""
                    aria-hidden="true"
                    className="size-4 shrink-0 object-contain"
                  />
                )}
                <span className="truncate">{target.label}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
