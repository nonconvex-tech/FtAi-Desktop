import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconRefresh, IconTrash } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { worktreeNeedsAttention } from "@/services/worktree.service";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";
import { Switch } from "../ui/Switch";
import { Confirmation } from "../capabilities/common";

export function WorktreeSettings() {
  const app = useApplication(),
    controller = app.worktreeSettings!,
    state = useStore(controller.store),
    sessions = useStore(app.workspace.store, (state) => state.sessions),
    { t } = useCoreMessages();
  const [limit, setLimit] = useState<string | null>(null);
  useEffect(() => {
    void controller.connect().then(() => controller.refresh());
  }, [controller]);
  // 刷新、删除与偏好保存的错误走主界面提示（page 模式），不在列表上方插红字；
  // 只提示本页打开期间新出现的错误，旧页面留下的错误不会在重新进入时重放。
  useEffect(
    () =>
      controller.store.subscribe((next, previous) => {
        if (next.error && next.error !== previous.error)
          app.foundation.notices.showNotice("error", next.error, {
            page: true,
          });
      }),
    [controller],
  );
  const bound = (path: string) =>
    [...sessions.values()].find((session) => session.worktree?.path === path);
  const needsAttention = (item: (typeof state.managed)[number]) =>
    worktreeNeedsAttention(item, (path) =>
      [...sessions.values()].some(
        (session) => session.worktree?.path === path && !session.archived,
      ),
    );
  const grouped = new Map<string | null, typeof state.managed>();
  for (const item of state.managed)
    grouped.set(item.projectPath, [
      ...(grouped.get(item.projectPath) ?? []),
      item,
    ]);
  const groups = [...grouped]
    .map(
      ([path, items]) =>
        [
          path,
          items.sort(
            (a, b) => Number(needsAttention(b)) - Number(needsAttention(a)),
          ),
        ] as const,
    )
    .sort(
      ([a, aa], [b, bb]) =>
        Number(bb.some(needsAttention)) - Number(aa.some(needsAttention)) ||
        (a ?? "￿").localeCompare(b ?? "￿"),
    );
  const count = state.managed.filter(needsAttention).length,
    confirm = state.confirm;
  const commit = () => {
    if (limit === null) return;
    const value = Number(limit);
    setLimit(null);
    if (Number.isFinite(value)) void controller.setKeepLimit(value);
  };
  return (
    <SettingsPage
      title={t("settings.worktrees.title")}
      description={t("settings.worktrees.description")}
      action={
        <Button
          variant="ghost"
          disabled={state.loading}
          onClick={() => {
            void controller.refresh();
          }}
        >
          {state.loading ? <Spinner /> : <IconRefresh />}
          {t("settings.worktrees.refresh")}
        </Button>
      }
    >
      <SettingsGroup title={t("settings.worktrees.groupTitle")}>
        <SettingsRow
          title={t("settings.worktrees.root")}
          description={state.root || t("settings.worktrees.rootUnavailable")}
        />
        <SettingsRow
          title={t("settings.worktrees.autoCleanup")}
          description={t("settings.worktrees.autoCleanupDescription")}
          action={
            // 未就绪或保存中的切换由 store 忽略，开关本身不禁用。
            <Switch
              checked={state.autoCleanup}
              aria-label={t("settings.worktrees.autoCleanup")}
              onCheckedChange={(value) => {
                void controller.setAutoCleanup(value);
              }}
            />
          }
        />
        <SettingsRow
          title={t("settings.worktrees.keepLimit")}
          description={t("settings.worktrees.keepLimitDescription")}
          action={
            <Input
              type="number"
              min={1}
              max={500}
              className="w-24"
              aria-label={t("settings.worktrees.keepLimit")}
              disabled={!state.autoCleanup}
              value={limit ?? String(state.keepLimit)}
              onFocus={() => setLimit(String(state.keepLimit))}
              onChange={(event) => setLimit(event.target.value)}
              onBlur={commit}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commit();
                }
              }}
            />
          }
        />
      </SettingsGroup>
      {count > 0 && (
        <SettingsGroup variant="plain">
          <Notice tone="warning" title={t("settings.worktrees.attentionSummary", { count }, count)} />
        </SettingsGroup>
      )}
      {!state.loading && !state.managed.length && (
        <SettingsGroup variant="plain">
          <p className="py-6 text-sm text-muted-foreground">
            {t("settings.worktrees.empty")}
          </p>
        </SettingsGroup>
      )}
      {groups.map(([path, items]) => (
        <SettingsGroup
          key={path ?? "unknown"}
          title={
            path
              ? path.split(/[\\/]/).filter(Boolean).pop() ?? path
              : t("settings.worktrees.unknownRepo")
          }
          description={path ?? undefined}
        >
          {items.map((item) => {
            const session = bound(item.path);
            return (
              <SettingsRow
                key={item.path}
                title={item.branch}
                description={item.path}
                className={
                  needsAttention(item) ? "settings-row-attention" : undefined
                }
                action={
                  <Button
                    variant="outline"
                    disabled={state.busyPath === item.path}
                    onClick={() => {
                      void controller.remove(item);
                    }}
                  >
                    <IconTrash />
                    {t("common.delete")}
                  </Button>
                }
              >
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                  {session ? (
                    <>
                      <span className="text-muted-foreground">
                        {t("settings.worktrees.conversation")}
                      </span>
                      <span>
                        {session.title}
                        {session.archived && (
                          <span className="text-muted-foreground">
                            {t("settings.worktrees.archivedSuffix")}
                          </span>
                        )}
                      </span>
                    </>
                  ) : (
                    <Badge>{t("settings.worktrees.noConversation")}</Badge>
                  )}
                  {item.isDirty && (
                    <Badge tone="warning">{t("worktree.hasLocalChanges")}</Badge>
                  )}
                  {!item.projectPath && (
                    <Badge tone="danger">{t("settings.worktrees.unknownRepo")}</Badge>
                  )}
                </div>
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      ))}
      {confirm && (
        <Confirmation
          title={t(
            confirm.orphan
              ? "settings.worktrees.orphanRemoveTitle"
              : "worktree.cleanupDirtyTitle",
          )}
          description={t(
            confirm.orphan
              ? "settings.worktrees.orphanRemoveDescription"
              : "worktree.cleanupConfirmDescription",
          )}
          // 只有主仓库不可达的确认框给出路径：删的是目录本身，用户要看清删哪里。
          detail={confirm.orphan ? confirm.item.path : undefined}
          action={t(
            confirm.orphan
              ? "settings.worktrees.orphanRemoveConfirm"
              : "worktree.discard",
          )}
          destructive
          onClose={() => controller.dismissConfirm()}
          onConfirm={() => {
            // 确认即关闭，删除在后台进行，进行中状态落在行内按钮上。
            const item = confirm.item;
            controller.dismissConfirm();
            void controller.remove(item, true);
          }}
        />
      )}
    </SettingsPage>
  );
}
