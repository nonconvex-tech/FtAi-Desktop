import { useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  IconAdjustmentsHorizontal,
  IconArchiveOff,
  IconChevronDown,
  IconFolder,
  IconMessageCircle,
  IconSearch,
  IconTrash,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { NO_REMOTE_DEVICES } from "@/composables/react/useSessionStates";
import { useShell } from "@/composables/react/useShell";
import { formatDateTime } from "@/lib/time";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "@ftai/design-system";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { AUTO_ARCHIVE_DAYS, type AutoArchiveDays } from "@/stores/react/auto-archive";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/DropdownMenu";

const SORT_OPTIONS = ["updatedAt", "alphabetical"] as const;

export function ArchivedSettings() {
  const app = useApplication(),
    workspace = useStore(app.workspace.store),
    pending = useStore(app.sessionOperations.store, (state) => state.pending),
    devices = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (state) => state.devices),
    shell = useShell(),
    messages = useCoreMessages(),
    { t } = messages;
  const offlineDevices = new Set(
    devices.filter((device) => device.status.kind !== "ready").map((device) => device.serverId),
  );
  const [query, setQuery] = useState(""),
    [sort, setSort] = useState("updatedAt"),
    [filter, setFilter] = useState("__all__");
  const archived = [...workspace.sessions.values()].filter(
    (session) => session.archived && !session.pending && !session.ephemeralKind,
  );
  const projectOptions = workspace.projects
    .map((project) => ({ value: project.id, label: project.name }))
    .sort((a, b) => a.label.localeCompare(b.label, messages.locale()));
  const filterLabel =
    filter === "__all__"
      ? t("settings.archivedProjects.allProjects")
      : filter === "__none__"
        ? t("settings.archivedProjects.conversations")
        : projectOptions.find((option) => option.value === filter)?.label ??
          t("settings.archivedProjects.allProjects");
  const groups = new Map<string | null, typeof archived>();
  const projectName = (id: string | null) =>
    id
      ? workspace.projects.find((project) => project.id === id)?.name ??
        t("settings.archivedProjects.removedProject")
      : t("settings.archivedProjects.conversations");
  for (const session of archived) {
    if (
      filter !== "__all__" &&
      session.projectId !== (filter === "__none__" ? null : filter)
    )
      continue;
    const search = query.trim().toLocaleLowerCase(messages.locale());
    if (
      search &&
      !`${session.title} ${projectName(session.projectId)}`
        .toLocaleLowerCase(messages.locale())
        .includes(search)
    )
      continue;
    groups.set(session.projectId, [
      ...(groups.get(session.projectId) ?? []),
      session,
    ]);
  }
  const sorted = [...groups]
    .map(([id, sessions]) => ({
      id,
      name: projectName(id),
      sessions: sessions.sort((a, b) =>
        sort === "alphabetical"
          ? a.title.localeCompare(b.title, messages.locale())
          : b.updatedAt - a.updatedAt,
      ),
    }))
    .sort((a, b) =>
      sort === "alphabetical"
        ? a.name.localeCompare(b.name, messages.locale())
        : b.sessions[0].updatedAt - a.sessions[0].updatedAt,
    );
  async function restore(id: string) {
    if (!(await app.sessionOperations.restore(id))) return;
    app.foundation.notices.showNotice("success", "", {
      messageKey: "settings.archivedProjects.restoreToast.message",
      actions: [
        {
          get label() {
            return t("settings.archivedProjects.restoreToast.viewNow");
          },
          onClick() {
            app.chatNavigation.openSession(id);
            shell.openHome();
          },
        },
      ],
    });
  }
  return (
    <SettingsPage
      title={t("settings.archivedProjects.title")}
      description={t("settings.archivedProjects.description")}
      toolbar={
        <>
          <div className="relative min-w-0 flex-1">
            <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-9 pl-9"
              aria-label={t("settings.archivedProjects.searchLabel")}
              placeholder={t("settings.archivedProjects.searchPlaceholder")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {/* 排序与项目筛选用下拉菜单单选，先排序后筛选；选中项右侧打勾。 */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="lg"
                className="min-w-44 justify-between gap-3 px-3"
                aria-label={t("settings.archivedProjects.sortLabel")}
              >
                <span className="flex items-center gap-2">
                  <IconAdjustmentsHorizontal className="size-4 text-muted-foreground" />
                  {t(`settings.archivedProjects.sort.${sort}`)}
                </span>
                <IconChevronDown className="size-4 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuRadioGroup value={sort} onValueChange={setSort}>
                {SORT_OPTIONS.map((value) => (
                  <DropdownMenuRadioItem
                    key={value}
                    value={value}
                    indicator="check"
                    indicatorPosition="right"
                  >
                    {t(`settings.archivedProjects.sort.${value}`)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="lg"
                className="min-w-44 justify-between gap-3 px-3"
                aria-label={t("settings.archivedProjects.projectFilterLabel")}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {filter === "__none__" ? (
                    <IconMessageCircle className="size-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <IconFolder className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate">{filterLabel}</span>
                </span>
                <IconChevronDown className="size-4 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuRadioGroup value={filter} onValueChange={setFilter}>
                <DropdownMenuRadioItem
                  value="__all__"
                  indicator="check"
                  indicatorPosition="right"
                >
                  {t("settings.archivedProjects.allProjects")}
                </DropdownMenuRadioItem>
                {projectOptions.length > 0 && <DropdownMenuSeparator />}
                {projectOptions.map((option) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                    indicator="check"
                    indicatorPosition="right"
                  >
                    {option.label}
                  </DropdownMenuRadioItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuRadioItem
                  value="__none__"
                  indicator="check"
                  indicatorPosition="right"
                >
                  {t("settings.archivedProjects.conversations")}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    >
      <AutoArchiveGroup />
      {/* 空状态与无匹配态是整页态，不进卡片；没有任何归档对话时不论筛选都显示空状态。 */}
      {!archived.length ? (
        <SettingsGroup variant="plain">
          <div className="flex min-h-48 flex-col items-center justify-center text-center">
            <IconArchiveOff className="mb-3 size-8 text-muted-foreground/60" />
            <div className="text-sm font-medium">
              {t("settings.archivedProjects.empty")}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {t("settings.archivedProjects.emptyDescription")}
            </div>
          </div>
        </SettingsGroup>
      ) : !sorted.length ? (
        <SettingsGroup variant="plain">
          <div className="flex min-h-48 flex-col items-center justify-center text-center">
            <div className="text-sm font-medium">
              {t("settings.archivedProjects.noMatches")}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {t("settings.archivedProjects.noMatchesDescription")}
            </div>
          </div>
        </SettingsGroup>
      ) : (
        sorted.map((group) => (
          <SettingsGroup
            key={group.id ?? "__none__"}
            title={group.name}
            titlePrefix={
              group.id ? (
                <IconFolder className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <IconMessageCircle className="size-4 shrink-0 text-muted-foreground" />
              )
            }
            titleSuffix={
              <span className="shrink-0 text-xs font-normal text-muted-foreground">
                {t(
                  "settings.archivedProjects.conversationCount",
                  { count: group.sessions.length },
                  group.sessions.length,
                )}
              </span>
            }
          >
            {group.sessions.map((session) => {
              const offline = session.device !== undefined && offlineDevices.has(session.device);
              return (
                <SettingsRow
                  key={session.id}
                  title={session.title || t("session.newSession")}
                  description={formatDateTime(
                    session.updatedAt,
                    messages.locale(),
                  )}
                  truncateTitle
                  action={
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        variant="outline"
                        size="lg"
                        className="h-8 shrink-0 px-3"
                        disabled={
                          offline ||
                          pending.has(session.id) ||
                          !app.sessionOperations.canOperate(session.id, "restore")
                        }
                        onClick={() => {
                          void restore(session.id);
                        }}
                      >
                        {t("settings.archivedProjects.restore")}
                      </Button>
                      <Button
                        variant="outline"
                        size="lg"
                        className="group h-8 shrink-0 gap-1.5 px-3"
                        disabled={
                          offline ||
                          pending.has(session.id) ||
                          !app.sessionOperations.canRequestDelete(session.id)
                        }
                        onClick={() => {
                          void app.sessionOperations.requestDelete(session.id);
                        }}
                      >
                        <IconTrash className="size-4 group-hover:text-destructive" />
                        {t("common.delete")}
                      </Button>
                    </div>
                  }
                />
              );
            })}
          </SettingsGroup>
        ))
      )}
    </SettingsPage>
  );
}

/**
 * 自动归档不活跃的对话：关闭或 7、14、30、90 天，只记在本机。
 * 应用没给这项能力时不显示。
 */
function AutoArchiveGroup() {
  const app = useApplication(),
    { t, n } = useCoreMessages();
  const auto = app.autoArchive;
  const days = useStore(auto?.store ?? NO_AUTO_ARCHIVE, (state) => state.days);
  if (!auto) return null;
  const title = t("settings.archivedProjects.autoArchive.title");
  return (
    <SettingsGroup>
      <SettingsRow
        title={title}
        description={t("settings.archivedProjects.autoArchive.description")}
        action={
          <Select
            className="h-8 w-36"
            aria-label={title}
            value={String(days)}
            options={AUTO_ARCHIVE_DAYS.map((value) => ({
              value: String(value),
              label: value
                ? t("settings.archivedProjects.autoArchive.after", { count: n(value) }, value)
                : t("settings.archivedProjects.autoArchive.off"),
            }))}
            onValueChange={(value) => auto.setDays(Number(value) as AutoArchiveDays)}
          />
        }
      />
    </SettingsGroup>
  );
}
const NO_AUTO_ARCHIVE = createStore(() => ({ days: 0 as AutoArchiveDays }));
