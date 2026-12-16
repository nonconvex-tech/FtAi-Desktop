import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconLoader2, IconPencil, IconSparkles, IconTrash } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useShell } from "@/composables/react/useShell";
import { logger } from "@/lib/logger";
import type { MemoryTarget } from "@/services/auto-memory.service";
import type { BaseStyle, Personalization, TraitLevel } from "@/services/personalization.service";
import type { ReactPersonalization } from "@/stores/react/personalization";
import { noAgentPresets, presetDescription, presetName, presetsSelectable } from "@/stores/react/agent-presets";
import type { MemoryContent, MemoryEntry } from "@/types/host/memory";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "../ui/Button";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";

const BASE_STYLES: readonly BaseStyle[] = ["default", "professional", "friendly", "candid", "efficient"];
const LEVELS: readonly TraitLevel[] = ["less", "default", "more"];
const TRAITS = ["warmth", "enthusiasm", "headersAndLists", "emoji"] as const;
/** 两个子视图（settingsDetail）：个人指令编辑与按项目管理记忆。 */
export const PERSONALIZATION_DETAILS = { instructions: "instructions", memories: "memories" } as const;

/** 设置页「个性化」：回复风格、个人指令、记忆、新对话的联网搜索默认值和 Git 提交署名。 */
export function PersonalizationSettings() {
  const app = useApplication(),
    personalization = app.personalization!,
    shell = useShell(),
    detail = useStore(shell.store, (state) => state.settingsDetail);
  if (detail === PERSONALIZATION_DETAILS.instructions)
    return <InstructionsEditor model={personalization} onBack={() => shell.setSettingsDetail(null)} />;
  if (detail === PERSONALIZATION_DETAILS.memories)
    return <MemoryManager model={personalization} onBack={() => shell.setSettingsDetail(null)} />;
  return <Overview model={personalization} />;
}

/**
 * 新对话默认用的 Agent 预设（stores/react/agent-presets.ts）：只在有两个以上预设时出现。选的预设不在了（插件停用）时宿主照样记着，
 * 新对话暂用内置的，说明里写明。
 */
function AgentPresetGroup() {
  const app = useApplication(),
    { t } = useCoreMessages(),
    roster = useStore(app.agentPresets?.store ?? noAgentPresets, (state) => state.roster),
    names = useStore(app.agentPresets?.store ?? noAgentPresets, (state) => state.names),
    busy = useStore(app.agentPresets?.store ?? noAgentPresets, (state) => state.busy);
  // 选的默认预设不在了：只剩内置预设时也留着这一组，说明新对话暂用 FtAi
  const lost = roster && roster.selectedDefault !== undefined && roster.selectedDefault !== roster.defaultId ? roster.selectedDefault : undefined;
  if (!app.agentPresets || !roster || (!presetsSelectable(roster) && lost === undefined)) return null;
  const presets = app.agentPresets,
    current = roster.presets.find((row) => row.id === roster.defaultId) ?? roster.presets[0]!;
  return (
    <SettingsGroup title={t("settings.personalization.agentPreset.group")} description={t("settings.personalization.agentPreset.description")}>
      <SettingsRow
        title={t("settings.personalization.agentPreset.default")}
        description={lost !== undefined ? t("settings.personalization.agentPreset.lost", { preset: names[lost] ?? lost }) : presetDescription(current, t)}
        action={
          <Select
            className="h-8 w-44"
            aria-label={t("settings.personalization.agentPreset.default")}
            value={current.id}
            disabled={busy}
            options={roster.presets.map((row) => ({ value: row.id, label: presetName(row, t) }))}
            onValueChange={(value) => void presets.setDefault(value)}
          />
        }
      />
    </SettingsGroup>
  );
}

function Overview({ model }: { model: ReactPersonalization }) {
  const app = useApplication(),
    shell = useShell(),
    { t } = useCoreMessages(),
    state = useStore(model.store);
  useEffect(() => {
    void model.load();
    void model.loadInstructions();
  }, [model]);
  const settings = state.settings,
    disabled = !settings || state.saving;
  const set = (patch: Partial<Personalization>) => void model.update(patch);
  return (
    <SettingsPage title={t("settings.personalization.title")} description={t("settings.personalization.description")}>
      <AgentPresetGroup />
      <SettingsGroup
        title={t("settings.personalization.style.group")}
        description={t("settings.personalization.style.description")}
        action={
          state.loadFailed && (
            <Button variant="outline" size="sm" className="h-8 shrink-0 px-3" disabled={state.loading} onClick={() => void model.load()}>
              {t("settings.personalization.retry")}
            </Button>
          )
        }
      >
        <SettingsRow
          title={t("settings.personalization.style.base.title")}
          description={t(`settings.personalization.style.base.descriptions.${settings?.baseStyle ?? "default"}`)}
          action={
            <Select
              className="h-8 w-36"
              aria-label={t("settings.personalization.style.base.title")}
              value={settings?.baseStyle ?? "default"}
              disabled={disabled}
              options={BASE_STYLES.map((value) => ({ value, label: t(`settings.personalization.style.base.options.${value}`) }))}
              onValueChange={(value) => set({ baseStyle: value as BaseStyle })}
            />
          }
        />
        {TRAITS.map((key) => (
          <SettingsRow
            key={key}
            title={t(`settings.personalization.style.${key}.title`)}
            description={t(`settings.personalization.style.${key}.description`)}
            action={
              <Select
                className="h-8 w-36"
                aria-label={t(`settings.personalization.style.${key}.title`)}
                value={settings?.[key] ?? "default"}
                disabled={disabled}
                options={LEVELS.map((value) => ({ value, label: t(`settings.personalization.style.levels.${value}`) }))}
                onValueChange={(value) => set({ [key]: value as TraitLevel })}
              />
            }
          />
        ))}
      </SettingsGroup>
      <SettingsGroup title={t("settings.personalization.instructions.group")}>
        <SettingsRow
          title={t("settings.personalization.instructions.title")}
          description={
            state.instructions?.content.trim()
              ? t("settings.personalization.instructions.rowSet")
              : t("settings.personalization.instructions.rowEmpty")
          }
          action={
            <Button
              variant="outline"
              size="sm"
              className="h-8 shrink-0 gap-2 px-3"
              onClick={() => shell.setSettingsDetail(PERSONALIZATION_DETAILS.instructions)}
            >
              <IconPencil className="size-4" />
              {t("settings.personalization.instructions.edit")}
            </Button>
          }
        />
      </SettingsGroup>
      <SettingsGroup title={t("settings.personalization.memory.group")}>
        {app.personalSettings && <AutoMemoryRows />}
        <SettingsRow
          title={t("settings.personalization.memory.manage.title")}
          description={t("settings.personalization.memory.manage.description")}
          action={
            <Button
              variant="outline"
              size="sm"
              className="h-8 shrink-0 px-3"
              onClick={() => shell.setSettingsDetail(PERSONALIZATION_DETAILS.memories)}
            >
              {t("settings.personalization.memory.manage.action")}
            </Button>
          }
        />
      </SettingsGroup>
      <SettingsGroup title={t("settings.personalization.webSearch.group")}>
        <WebSearchDefaultRow />
      </SettingsGroup>
      <SettingsGroup title={t("settings.personalization.git.group")}>
        <SettingsRow
          title={t("settings.personalization.git.title")}
          description={t("settings.personalization.git.description")}
          action={
            <Switch
              checked={settings?.gitCommitAttribution ?? false}
              disabled={disabled}
              onCheckedChange={(gitCommitAttribution) => set({ gitCommitAttribution })}
              aria-label={t("settings.personalization.git.title")}
            />
          }
        />
      </SettingsGroup>
    </SettingsPage>
  );
}

/** 自动记忆总开关与定期整理记忆开关（依赖总开关，开启时才展示）。 */
function AutoMemoryRows() {
  const personal = useApplication().personalSettings!,
    state = useStore(personal.store),
    { t } = useCoreMessages();
  useEffect(() => {
    void personal.loadMemory();
    void personal.loadAutoConsolidate();
  }, [personal]);
  return (
    <>
      <SettingsRow
        title={t("settings.personalization.memory.auto.title")}
        description={t("settings.personalization.memory.auto.description")}
        action={
          <Switch
            checked={state.memoryEnabled}
            // 只在读取中、更新中禁用：读取失败后仍可切换，写入后以宿主读回的值为准
            disabled={state.memoryLoading || state.memoryUpdating}
            onCheckedChange={(value) => {
              void personal.setMemory(value);
            }}
            aria-label={t("settings.personalization.memory.auto.title")}
          />
        }
      />
      {state.memoryEnabled && (
        <SettingsRow
          title={t("settings.personalization.memory.autoConsolidate.title")}
          description={t("settings.personalization.memory.autoConsolidate.description")}
          action={
            <Switch
              checked={state.autoConsolidateEnabled}
              disabled={state.autoConsolidateLoading || state.autoConsolidateUpdating}
              onCheckedChange={(value) => {
                void personal.setAutoConsolidate(value);
              }}
              aria-label={t("settings.personalization.memory.autoConsolidate.title")}
            />
          }
        />
      )}
    </>
  );
}

function WebSearchDefaultRow() {
  const app = useApplication(),
    { t } = useCoreMessages(),
    enabled = useStore(app.workspace.store, (state) => state.defaultWebSearch),
    hydrated = useStore(app.workspace.store, (state) => state.hydrated);
  return (
    <SettingsRow
      title={t("settings.personalization.webSearch.title")}
      description={t("settings.personalization.webSearch.description")}
      action={
        <Switch
          checked={enabled}
          disabled={!hydrated}
          onCheckedChange={(value) => {
            void app.workspace.setDefaultWebSearch(value).catch((error) => {
              logger.warn("[react:settings] saving web search default failed", error);
              app.foundation.notices.showNotice("error", t("settings.personalization.webSearch.saveFailed"), { page: true });
            });
          }}
          aria-label={t("settings.personalization.webSearch.title")}
        />
      }
    />
  );
}

/** 个人指令的编辑子视图：编辑 FTAI_HOST_HOME/AGENTS.md，清空保存即删除文件。 */
function InstructionsEditor({ model, onBack }: { model: ReactPersonalization; onBack(): void }) {
  const { t, n } = useCoreMessages(),
    state = useStore(model.store),
    saved = state.instructions;
  // 草稿在读到文件内容后才能编辑；只在文件内容变了时（第一次读到、保存之后）换成文件的内容，重读到同样的内容不打断输入
  const [draft, setDraft] = useState<string | null>(null);
  const savedContent = saved?.content;
  useEffect(() => {
    void model.loadInstructions();
  }, [model]);
  useEffect(() => {
    if (savedContent !== undefined) setDraft(savedContent);
  }, [savedContent]);
  const max = saved?.maxChars ?? 0,
    count = draft === null ? 0 : [...draft].length,
    tooLong = !!saved && count > max,
    changed = !!saved && draft !== null && draft !== saved.content;
  const fileHint = saved ? t("settings.personalization.instructions.file", { path: saved.path }) : undefined;
  return (
    <SettingsPage
      back
      onBack={onBack}
      title={t("settings.personalization.instructions.title")}
      description={t("settings.personalization.instructions.description")}
    >
      {/* 单层一体化编辑器卡片：外层 .settings-card 承载边框与焦点环，内部无框文本域配合底栏路径/计数/保存。 */}
      <SettingsGroup cardClassName={tooLong ? "settings-editor-card is-invalid" : "settings-editor-card"}>
        <textarea
          className="settings-editor-textarea"
          aria-label={t("settings.personalization.instructions.title")}
          aria-invalid={tooLong || undefined}
          value={draft ?? ""}
          disabled={draft === null || state.instructionsSaving}
          placeholder={t("settings.personalization.instructions.placeholder")}
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="settings-editor-footer">
          <span className="settings-editor-path" title={fileHint}>
            {fileHint ?? ""}
          </span>
          <div className="settings-editor-actions">
            {saved && (
              <span className={`text-xs tabular-nums ${tooLong ? "text-destructive" : "text-muted-foreground"}`}>
                {t("settings.personalization.instructions.count", { count: n(count), max: n(max) })}
              </span>
            )}
            <Button
              size="sm"
              className="h-8 shrink-0 gap-1.5 px-4"
              disabled={!changed || tooLong || state.instructionsSaving}
              onClick={() => {
                if (draft !== null) void model.saveInstructions(draft);
              }}
            >
              {state.instructionsSaving && <IconLoader2 className="size-3.5 animate-spin" />}
              {t(state.instructionsSaving ? "settings.personalization.instructions.saving" : "settings.personalization.instructions.save")}
            </Button>
          </div>
        </div>
      </SettingsGroup>
      {saved?.sharedPath && (
        <p className="break-all px-1 text-xs text-muted-foreground">
          {t("settings.personalization.instructions.shared", { path: saved.sharedPath })}
        </p>
      )}
    </SettingsPage>
  );
}

const ACCOUNT_OPTION_VALUE = "__account__";

/** 管理记忆的子视图：可在账号全局记忆与各本机项目之间切换，支持查看、审阅整理、删除单条或全部。 */
function MemoryManager({ model, onBack }: { model: ReactPersonalization; onBack(): void }) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(model.store),
    // 记忆存在本机：远程设备上的项目不在这里列出
    projects = useStore(app.workspace.store, (workspace) => workspace.projects).filter(
      (project) => project.device === undefined && project.folderPath,
    );
  const initialOption =
    state.memoryScope === "project" &&
    state.memoryProject &&
    projects.some((project) => project.folderPath === state.memoryProject)
      ? state.memoryProject
      : ACCOUNT_OPTION_VALUE;
  const [chosen, setChosen] = useState<string>(initialOption);
  const selectedProject =
    chosen === ACCOUNT_OPTION_VALUE
      ? null
      : projects.find((project) => project.folderPath === chosen) ?? null;
  const isAccount = chosen === ACCOUNT_OPTION_VALUE || !selectedProject;
  const activeValue = isAccount ? ACCOUNT_OPTION_VALUE : selectedProject.folderPath;
  const activeTargetKey = isAccount ? "account" : `project:${selectedProject.folderPath}`;
  const activeLabel = isAccount ? t("settings.personalization.memory.accountLabel") : selectedProject.name;
  const activeDescription = isAccount
    ? state.memoryAccountInfo?.signedIn
      ? t("settings.personalization.memory.accountSignedIn")
      : t("settings.personalization.memory.accountLocal")
    : selectedProject.folderPath;

  const [viewing, setViewing] = useState<{ entry: MemoryEntry; content: MemoryContent | null } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const currentTarget = (): MemoryTarget =>
    isAccount ? { scope: "account" } : { scope: "project", project: selectedProject!.folderPath };

  useEffect(() => {
    void model.loadAccountInfo();
  }, [model]);
  useEffect(() => {
    void model.loadMemories(
      isAccount ? { scope: "account" } : { scope: "project", project: selectedProject!.folderPath },
    );
  }, [model, isAccount, selectedProject?.folderPath]);

  const entries = state.memoryTargetKey === activeTargetKey ? state.memories : null;
  const preview = state.consolidationPreview;

  async function view(entry: MemoryEntry) {
    setViewing({ entry, content: null });
    const content = await model.readMemory(currentTarget(), entry.name);
    if (content) setViewing((current) => (current?.entry.name === entry.name ? { entry, content } : current));
    else setViewing(null);
  }

  const scopeOptions = [
    { value: ACCOUNT_OPTION_VALUE, label: t("settings.personalization.memory.accountLabel") },
    ...projects.map((project) => ({ value: project.folderPath, label: project.name })),
  ];

  return (
    <SettingsPage
      back
      onBack={onBack}
      title={t("settings.personalization.memory.page.title")}
      description={t("settings.personalization.memory.page.description")}
    >
      <SettingsGroup>
        <SettingsRow
          title={t("settings.personalization.memory.scope")}
          description={activeDescription}
          action={
            <Select
              className="h-8 w-44"
              aria-label={t("settings.personalization.memory.scope")}
              value={activeValue}
              options={scopeOptions}
              onValueChange={setChosen}
            />
          }
        />
      </SettingsGroup>
      {entries === null ? (
        <SettingsGroup variant="plain">
          <IconLoader2 aria-hidden className="size-4 animate-spin text-muted-foreground" />
        </SettingsGroup>
      ) : entries.length === 0 ? (
        <SettingsGroup variant="plain">
          <p className="text-sm text-muted-foreground">
            {t(isAccount ? "settings.personalization.memory.emptyAccount" : "settings.personalization.memory.empty")}
          </p>
        </SettingsGroup>
      ) : (
        <SettingsGroup
          title={t("settings.personalization.memory.count", { n: entries.length })}
          action={
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="h-8 shrink-0 gap-2 px-3"
                disabled={state.memoriesBusy || state.consolidationLoading || state.consolidationApplying}
                onClick={() => void model.previewConsolidation(currentTarget())}
              >
                {state.consolidationLoading ? (
                  <IconLoader2 className="size-4 animate-spin" />
                ) : (
                  <IconSparkles className="size-4" />
                )}
                {t(
                  state.consolidationLoading
                    ? "settings.personalization.memory.consolidate.running"
                    : "settings.personalization.memory.consolidate.action",
                )}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="group h-8 shrink-0 gap-2 px-3"
                disabled={state.memoriesBusy || state.consolidationLoading || state.consolidationApplying}
                onClick={() => setConfirmClear(true)}
              >
                <IconTrash className="size-4 group-hover:text-destructive" />
                {t("settings.personalization.memory.deleteAll")}
              </Button>
            </div>
          }
        >
          {entries.map((entry) => (
            <SettingsRow
              key={entry.name}
              title={entry.title}
              description={entry.description}
              action={
                <Button variant="outline" size="sm" className="h-8 shrink-0 px-3" onClick={() => void view(entry)}>
                  {t("settings.personalization.memory.view")}
                </Button>
              }
            />
          ))}
        </SettingsGroup>
      )}
      <Dialog open={viewing !== null} onOpenChange={(open) => !open && setViewing(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{viewing?.entry.title}</DialogTitle>
            <DialogDescription>{viewing?.entry.description}</DialogDescription>
          </DialogHeader>
          {viewing?.content ? (
            <div className="max-h-[50vh] overflow-y-auto">
              <pre className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{viewing.content.content}</pre>
              {viewing.content.truncated && (
                <p className="mt-2 text-xs text-muted-foreground">{t("settings.personalization.memory.truncated")}</p>
              )}
            </div>
          ) : (
            <IconLoader2 aria-hidden className="size-4 animate-spin text-muted-foreground" />
          )}
          <DialogFooter>
            <Button
              variant="outline"
              className="group gap-2"
              disabled={!viewing || state.memoriesBusy}
              onClick={() => {
                if (!viewing) return;
                const name = viewing.entry.name;
                void model.removeMemories(currentTarget(), name).then((ok) => ok && setViewing(null));
              }}
            >
              <IconTrash className="size-4 group-hover:text-destructive" />
              {t("settings.personalization.memory.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={confirmClear} onOpenChange={setConfirmClear}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("settings.personalization.memory.deleteAllTitle")}</DialogTitle>
            <DialogDescription>
              {t("settings.personalization.memory.deleteAllDescription", { project: activeLabel, n: entries?.length ?? 0 })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmClear(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={state.memoriesBusy}
              onClick={() => {
                setConfirmClear(false);
                void model.removeMemories(currentTarget());
              }}
            >
              {t("settings.personalization.memory.deleteAll")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open && !state.consolidationApplying) model.cancelConsolidation();
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{t("settings.personalization.memory.consolidate.dialogTitle")}</DialogTitle>
            <DialogDescription>
              {preview?.hasChanges
                ? preview.summary || t("settings.personalization.memory.consolidate.unchanged", { n: preview.unchangedCount })
                : t("settings.personalization.memory.consolidate.noChanges")}
            </DialogDescription>
          </DialogHeader>
          {preview?.hasChanges && (
            <div className="max-h-[60vh] space-y-3 overflow-y-auto">
              {preview.upserts.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t("settings.personalization.memory.consolidate.upsertsHeading", { n: preview.upserts.length })}
                  </p>
                  <div className="divide-y divide-border/60 rounded-surface-inner border border-border/70 bg-card">
                    {preview.upserts.map((item) => (
                      <div key={item.name} className="space-y-1 px-3 py-2.5">
                        <div className="flex items-baseline gap-2">
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-2xs font-medium ${
                              item.action === "create"
                                ? "bg-success/10 text-success"
                                : "bg-info/10 text-info"
                            }`}
                          >
                            {t(
                              item.action === "create"
                                ? "settings.personalization.memory.consolidate.badgeCreate"
                                : "settings.personalization.memory.consolidate.badgeUpdate",
                            )}
                          </span>
                          <span className="text-sm font-medium text-foreground">{item.title}</span>
                          <span className="text-2xs text-muted-foreground">{item.memoryType}</span>
                        </div>
                        <p className="text-xs leading-5 text-muted-foreground">{item.description}</p>
                        <p className="whitespace-pre-wrap text-xs leading-5 text-foreground/90 [overflow-wrap:anywhere]">
                          {item.content}
                        </p>
                        {item.why && (
                          <p className="text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">
                              {t("settings.personalization.memory.consolidate.whyLabel")}
                            </span>
                            {item.why}
                          </p>
                        )}
                        {item.howToApply && (
                          <p className="text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">
                              {t("settings.personalization.memory.consolidate.howLabel")}
                            </span>
                            {item.howToApply}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {preview.deletes.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t("settings.personalization.memory.consolidate.deletesHeading", { n: preview.deletes.length })}
                  </p>
                  <div className="divide-y divide-border/60 rounded-surface-inner border border-border/70 bg-card">
                    {preview.deletes.map((item) => (
                      <div key={item.name} className="space-y-1 px-3 py-2.5">
                        <div className="flex items-baseline gap-2">
                          <span className="rounded-md bg-destructive/10 px-1.5 py-0.5 text-2xs font-medium text-destructive">
                            {t("settings.personalization.memory.consolidate.badgeDelete")}
                          </span>
                          <span className="text-sm font-medium text-foreground">{item.title ?? item.name}</span>
                        </div>
                        {item.reason && <p className="text-xs leading-5 text-muted-foreground">{item.reason}</p>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {preview.unchangedCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t("settings.personalization.memory.consolidate.unchanged", { n: preview.unchangedCount })}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={state.consolidationApplying}
              onClick={() => model.cancelConsolidation()}
            >
              {t(preview?.hasChanges ? "common.cancel" : "common.close")}
            </Button>
            {preview?.hasChanges && (
              <Button
                variant="default"
                disabled={state.consolidationApplying}
                onClick={() => void model.applyConsolidation()}
              >
                {state.consolidationApplying && <IconLoader2 className="size-4 animate-spin" />}
                {t(
                  state.consolidationApplying
                    ? "settings.personalization.memory.consolidate.applying"
                    : "settings.personalization.memory.consolidate.apply",
                )}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPage>
  );
}
