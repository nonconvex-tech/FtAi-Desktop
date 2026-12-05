import type { ReactNode } from "react";
import { useStore } from "zustand";
import { IconChevronDown } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { isModelAvailable } from "@/lib/model-selection";
import { MAX_INTERVAL_MINUTES, SCHEDULE_REPEATS, SCHEDULE_WEEKDAY_KEYS, systemTimeZone } from "@/lib/schedule-timing";
import type { AutomationDraft } from "@/stores/react/automations";
import type { ActiveChatReasoningEffort } from "@/types";
import { Button } from "@ftai/design-system";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { Textarea } from "../ui/Textarea";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsRow } from "../settings/SettingsRow";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuCheckboxItem } from "../ui/DropdownMenu";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../ui/Dialog";

function Row({ title, children }: { title: string; children: ReactNode }) {
  return <SettingsRow title={title} action={children} />;
}

const TRIGGER =
  "h-8 min-w-0 max-w-60 justify-end gap-1.5 border-0 bg-transparent px-2 text-right shadow-none hover:bg-accent/60 focus:border-transparent data-[state=open]:bg-accent/60 [&>svg]:size-3.5 [&>svg]:shrink-0 [&>span]:min-w-0 [&>span]:truncate [&>span]:text-right";
/** 以 Button 充当的触发器另覆盖基础 Button 的胶囊圆角与字重。 */
/** 数字框隐藏原生步进按钮。 */
const NUMBER_INPUT =
  "h-8 w-16 border-0 bg-transparent px-2 text-right tabular-nums shadow-none focus-visible:border-transparent [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none";
/** 推理档位固定列出四档；所选模型不支持的档位在保存时由 store 收敛。 */
const EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const EFFORT_KEYS: Record<ActiveChatReasoningEffort, string> = {
  low: "chat.composer.effortLow",
  medium: "chat.composer.effortMedium",
  high: "chat.composer.effortHigh",
  xhigh: "chat.composer.effortXHigh",
};
function AutomationEditor() {
  const app = useApplication(), { t } = useCoreMessages(), automations = app.automations!;
  const { editor, busy, busyTasks, error } = useStore(automations.store);
  const workspace = useStore(app.workspace.store);
  if (!editor) return null;
  const { draft: d, expected } = editor;
  const task = expected && automations.task(expected.id);
  const ended = task?.status === "inactive";
  const missing = !!expected && !task;
  const patch = automations.patch;
  const schedule = (change: Partial<AutomationDraft["schedule"]>) => patch({ schedule: { ...d.schedule, ...change } });
  const settings = (change: Partial<AutomationDraft["session"]>) => patch({ session: { ...d.session, ...change } });
  const project = workspace.projects.find(project => project.id === d.session.projectId);
  const models = workspace.models.providers.flatMap(provider => provider.models.map(model => ({
    providerName: provider.name, model: model.id, value: JSON.stringify([provider.name, model.id]),
    label: `${provider.displayName || provider.name} · ${model.name || model.id}`,
  })));
  const modelKey = JSON.stringify([d.session.providerName, d.session.model]);
  const modelUnavailable =
    !!expected &&
    workspace.ready &&
    !!d.session.providerName &&
    !!d.session.model &&
    !isModelAvailable(workspace.models.providers, d.session.providerName, d.session.model);
  const times = Array.from(
    { length: 96 },
    (_, n) =>
      `${String(Math.floor(n / 4)).padStart(2, "0")}:${String((n % 4) * 15).padStart(2, "0")}`,
  );
  // 已有任务的非刻度时间继续列出，避免打开编辑器就改写计划；格式不合法的值不进选项。
  if (
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(d.schedule.time) &&
    !times.includes(d.schedule.time)
  ) {
    times.push(d.schedule.time);
    times.sort();
  }
  const timeZoneHint =
    d.schedule.repeat !== "interval" && d.timeZone !== systemTimeZone();
  /** 空值回写默认的 30 分钟，非空只回写上下限；区间内的小数留给保存时的整数校验。 */
  function commitInterval() {
    schedule({
      intervalMinutes: !Number.isFinite(d.schedule.intervalMinutes)
        ? 30
        : Math.min(
            MAX_INTERVAL_MINUTES,
            Math.max(1, d.schedule.intervalMinutes),
          ),
    });
  }
  /** 「第几分钟」提交时取整并限制在 0–59，空值回写 0。 */
  function commitMinute() {
    schedule({
      minute: Number.isFinite(d.schedule.minute)
        ? Math.max(0, Math.min(59, Math.floor(d.schedule.minute)))
        : 0,
    });
  }
  return <Dialog open onOpenChange={open => { if (!open) automations.close(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-lg overflow-y-auto" hideClose={!!busy}>
      <DialogHeader>
        <DialogTitle>{t(expected ? "automations.editor.editTitle" : "automations.editor.createTitle")}</DialogTitle>
        <DialogDescription className="sr-only">{t("automations.fields.prompt")}</DialogDescription>
      </DialogHeader>
      <form data-automation-editor={editor.source.mode} className="space-y-4" noValidate onSubmit={event => { event.preventDefault(); void automations.save(); }}>
        <fieldset disabled={!!busy || ended || missing} className="space-y-4">
          <label className="block space-y-1.5 text-sm font-medium">
            <span>{t("automations.fields.name")}</span>
            <Input value={d.name} placeholder={expected ? undefined : t("automations.fields.namePlaceholder")} onChange={event => patch({ name: event.target.value })} />
          </label>
          <label className="block space-y-1.5 text-sm font-medium">
            <span>{t("automations.fields.prompt")}</span><Textarea value={d.prompt} onChange={event => patch({ prompt: event.target.value })} />
          </label>
          <SettingsGroup>
          <Row title={t("automations.fields.repeat")}>
            <Select
              className={TRIGGER}
              aria-label={t("automations.fields.repeat")}
              value={d.schedule.repeat}
              options={SCHEDULE_REPEATS.map((value) => ({
                value,
                label: t(`automations.repeat.${value}`),
              }))}
              onValueChange={(value) =>
                schedule({
                  repeat: value as AutomationDraft["schedule"]["repeat"],
                })
              }
            />
          </Row>
          {d.schedule.repeat === "interval" && (
            <Row title={t("automations.fields.every")}>
              <span className="flex min-w-0 items-baseline gap-1 text-sm">
                <Input
                  type="number"
                  step="1"
                  min="1"
                  max={MAX_INTERVAL_MINUTES}
                  aria-label={t("automations.fields.every")}
                  className={NUMBER_INPUT}
                  value={
                    Number.isNaN(d.schedule.intervalMinutes)
                      ? ""
                      : d.schedule.intervalMinutes
                  }
                  onChange={(event) =>
                    schedule({
                      intervalMinutes:
                        event.target.value === ""
                          ? NaN
                          : Number(event.target.value),
                    })
                  }
                  onBlur={commitInterval}
                  // 回车只回写数值，不触发整张表单的提交。
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    commitInterval();
                  }}
                />
                <span className="shrink-0">
                  {t("automations.units.minute", {
                    count: d.schedule.intervalMinutes,
                  })}
                </span>
              </span>
            </Row>
          )}
          {d.schedule.repeat === "hourly" && (
            <Row title={t("automations.fields.minute")}>
              <Input
                type="number"
                min="0"
                max="59"
                step="1"
                className={NUMBER_INPUT}
                value={Number.isNaN(d.schedule.minute) ? "" : d.schedule.minute}
                aria-label={t("automations.fields.minute")}
                onChange={(event) =>
                  schedule({
                    minute:
                      event.target.value === ""
                        ? NaN
                        : Number(event.target.value),
                  })
                }
                onBlur={commitMinute}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  commitMinute();
                }}
              />
            </Row>
          )}
          {d.schedule.repeat === "weekly" && (
            <Row title={t("automations.fields.enabledOn")}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    className="h-8 min-w-0 max-w-60 justify-end gap-1.5 rounded-md bg-transparent px-2 text-right font-normal shadow-none hover:bg-accent/60 data-[state=open]:bg-accent/60"
                    aria-label={t("automations.fields.enabledOn")}
                  >
                    <span className="truncate">
                      {d.schedule.weekdays.length
                        ? d.schedule.weekdays
                            .map((day) =>
                              t(
                                `automations.weekdays.${SCHEDULE_WEEKDAY_KEYS[day - 1]}`,
                              ),
                            )
                            .join(t("automations.frequency.weekdaySeparator"))
                        : t("automations.placeholders.weekdays")}
                    </span>
                    <IconChevronDown className="size-3.5 shrink-0 opacity-50" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  {SCHEDULE_WEEKDAY_KEYS.map((key, n) => (
                    <DropdownMenuCheckboxItem
                      key={key}
                      checked={d.schedule.weekdays.includes(n + 1)}
                      onSelect={(event) => event.preventDefault()}
                      onCheckedChange={(checked) =>
                        schedule({
                          weekdays: checked
                            ? [...d.schedule.weekdays, n + 1].sort(
                                (a, b) => a - b,
                              )
                            : d.schedule.weekdays.filter(
                                (day) => day !== n + 1,
                              ),
                        })
                      }
                    >
                      {t(`automations.weekdays.${key}`)}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </Row>
          )}
          {d.schedule.repeat === "once" && (
            <Row title={t("automations.fields.date")}>
              <Input
                type="date"
                className="h-8 w-40 border-0 bg-transparent px-2 text-right shadow-none focus-visible:border-transparent"
                aria-label={t("automations.fields.date")}
                value={d.schedule.date}
                onChange={(event) => schedule({ date: event.target.value })}
              />
            </Row>
          )}
          {["daily", "weekdays", "weekly", "once"].includes(
            d.schedule.repeat,
          ) && (
            <Row title={t("automations.fields.time")}>
              <Select
                className={TRIGGER}
                aria-label={t("automations.fields.time")}
                value={d.schedule.time}
                options={times.map((value) => ({ value, label: value }))}
                onValueChange={(time) => schedule({ time })}
              />
            </Row>
          )}
          {d.schedule.repeat === "cron" && (
            <SettingsRow title={t("automations.fields.cron")} description={t("automations.hints.cron")} content={
              <Input
                className="font-mono" aria-label={t("automations.fields.cron")}
                autoComplete="off"
                spellCheck={false}
                value={d.schedule.cron}
                onChange={(event) => schedule({ cron: event.target.value })}
                placeholder={t("automations.placeholders.cron")}
              />
            } />
          )}

          </SettingsGroup>
          {timeZoneHint && <p className="text-xs text-muted-foreground">{t("automations.hints.timeZone", { timeZone: d.timeZone })}</p>}
          {/* 已有任务的模型不可用时默认展开高级选项，方便用户直接更换模型 */}
          <details key={editor.serial} open={modelUnavailable || undefined} className="space-y-2">
            <summary className="cursor-pointer text-sm font-medium">{t("automations.editor.advanced")}</summary>
            <SettingsGroup>
              <Row title={t("automations.fields.newChatPerRun")}><Switch aria-label={t("automations.fields.newChatPerRun")} checked={d.newChatPerRun} onCheckedChange={value => patch({ newChatPerRun: value, ...(!value ? { archiveSuccessfulRuns: false } : {}) })} /></Row>
              {d.newChatPerRun && <Row title={t("automations.fields.archiveSuccessfulRuns")}><Switch aria-label={t("automations.fields.archiveSuccessfulRuns")} checked={d.archiveSuccessfulRuns} onCheckedChange={value => patch({ archiveSuccessfulRuns: value })} /></Row>}
              <Row title={t("automations.fields.project")}>
                {expected ? <span className="text-sm text-muted-foreground">{project?.name ?? t("automations.fields.noProject")}</span> :
                  <Select aria-label={t("automations.fields.project")} className={TRIGGER} value={d.session.projectId ?? ""} options={[
                    { value: "", label: t("automations.fields.noProject") },
                    ...workspace.projects.filter(project => !project.device && !workspace.blockedProjects.has(project.id)).map(project => ({ value: project.id, label: project.name })),
                  ]} onValueChange={value => settings({ projectId: value || null })} />}
              </Row>
              <Row title={t("automations.fields.model")}>
                <Select aria-label={t("automations.fields.model")} className={TRIGGER} value={modelKey} placeholder={models.length ? t("automations.placeholders.model") : t("automations.placeholders.modelEmpty")} options={models} onValueChange={value => {
                  const choice = models.find(model => model.value === value);
                  if (choice) settings({ providerName: choice.providerName, model: choice.model });
                }} />
              </Row>
              <Row title={t("automations.fields.reasoningEffort")}>
                <Select aria-label={t("automations.fields.reasoningEffort")} className={TRIGGER} value={d.session.reasoningEffort} options={EFFORTS.map(value => ({ value, label: t(EFFORT_KEYS[value]) }))} onValueChange={value => settings({ reasoningEffort: value as ActiveChatReasoningEffort })} />
              </Row>
            </SettingsGroup>
            {modelUnavailable && <p role="alert" className="text-xs text-destructive">{t("automations.modelUnavailableHint")}</p>}
          </details>
        </fieldset>
        {(error || missing) && <p role="alert" className="text-sm text-destructive">{t(error ?? "automations.errors.notFound")}</p>}
        <DialogFooter>
          {expected ? <Button size="xl" type="button" variant="outline" disabled={!!busy || ended || !task || busyTasks.includes(task.id)} onClick={() => task && void automations.toggle(task)}>
            {t(task?.status === "paused" ? "automations.actions.continue" : "automations.actions.pause")}
          </Button> : <Button size="xl" type="button" variant="ghost" disabled={!!busy} onClick={() => automations.close()}>{t("common.cancel")}</Button>}
          {/* 这个任务正在暂停、运行或删除时不接保存，免得两个写入撞在一起 */}
          <Button size="xl" variant="primary" type="submit" disabled={!!busy || ended || missing || (!!task && busyTasks.includes(task.id))}>{t(expected ? "common.save" : "automations.actions.create")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

/** 放弃和删除的确认独立于页面挂载；失败保留目标与草稿，不能误关另一对象。 */
export function AutomationDialogs() {
  const app = useApplication();
  if (!app.automations) return null;
  return <><AutomationEditor /><Dialogs /></>;
}
/** 放弃改动的确认键用低饱和危险描边（同 Confirmation 的 appearance="outline"）。 */
const OUTLINE_DESTRUCTIVE =
  "border-destructive/30 text-destructive shadow-none hover:border-destructive/45 hover:bg-destructive/8 hover:text-destructive active:bg-destructive/12";
function Dialogs() {
  const a = useApplication().automations!,
    { t } = useCoreMessages(),
    state = useStore(a.store);
  // 删除只锁被删的那个任务；其他任务的操作不影响确认框。
  const deleting = !!state.busy || (!!state.deleteTarget && state.busyTasks.includes(state.deleteTarget.id));
  return (
    <>
      <Dialog
        open={!!state.pending}
        onOpenChange={(open) => {
          if (!open) a.cancelDiscard();
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("automations.discard.title")}</DialogTitle>
            <DialogDescription>
              <span className="block">
                {t("automations.discard.description")}
              </span>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="xl" variant="ghost" onClick={a.cancelDiscard}>
              {t("common.cancel")}
            </Button>
            <Button
              size="xl"
              variant="outline"
              className={OUTLINE_DESTRUCTIVE}
              disabled={!!state.busy}
              onClick={a.confirmDiscard}
            >
              {t("automations.discard.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!state.deleteTarget}
        onOpenChange={(open) => {
          if (!open) a.requestDelete(null);
        }}
      >
        {/* 删除在确认框里等结果：进行中不能关闭，失败留在框内说明并可重试。 */}
        <DialogContent
          className="max-w-md"
          hideClose={deleting}
          onEscapeKeyDown={(event) => {
            if (deleting) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (deleting) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("automations.delete.title")}</DialogTitle>
            <DialogDescription>
              <span className="block">
                {t("automations.delete.description", {
                  name: state.deleteTarget?.title ?? "",
                })}
              </span>
            </DialogDescription>
          </DialogHeader>
          {state.error && (
            <p role="alert" className="text-sm text-destructive">
              {t(state.error)}
            </p>
          )}
          <DialogFooter>
            <Button
              size="xl"
              variant="ghost"
              disabled={deleting}
              onClick={() => a.requestDelete(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              size="xl"
              variant="destructive"
              disabled={deleting}
              onClick={() => void a.remove()}
            >
              {t("common.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
