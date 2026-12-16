import { useEffect, useRef, useState, type ReactNode } from "react";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import {
  IconArrowFork,
  IconArrowsLeftRight,
  IconDeviceLaptop,
  IconChevronDown,
  IconAlertCircle,
  IconCheck,
  IconCircle,
  IconGitBranch,
  IconSearch,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useComboboxHighlight } from "@/composables/react/useComboboxHighlight";
import { useShell } from "@/composables/react/useShell";
import { cn } from "@/lib/utils";
import { worktreeActiveWorkspace } from "@/lib/workspace";
import {
  worktreeHandoffEntryVisible,
  worktreeHandoffEntryDisabled,
  worktreeHandoffMenuOptions,
  worktreeHandoffMode,
  worktreeHandoffProjectPath,
} from "@/lib/worktree-handoff-entry";
import {
  worktreeHandoffFailureMessage,
  worktreeHandoffIssueMessage,
} from "@/lib/worktree-handoff-presentation";
import {
  WorktreeError,
  type WorktreeEligibility,
  type WorktreeHandoffPreflight,
  type WorktreeHandoffTargets,
  type ManagedWorktree,
} from "@/services/worktree.service";
import type {
  WorktreeHandoffMilestone,
  WorktreeHandoffMilestoneStage,
  WorktreeHandoffMilestoneWorkspace,
  WorktreeDisplacedCheckout,
} from "@/types";
import type { WorktreeHandoffWorkspace } from "@/types/host/git";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/Popover";
import { RadioGroup, RadioGroupItem } from "../ui/RadioGroup";
import { Spinner } from "../ui/Spinner";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "../ui/Dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/DropdownMenu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { Confirmation } from "../capabilities/common";

const empty = createStore(() => ({
  pending: new Set<string>(),
  errors: new Map<string, unknown>(),
  orphans: [] as ManagedWorktree[],
  orphanNotice: false,
}));
function defaultBranch(title: string) {
  const slug = title
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/@\{/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 48)
    .replace(/[-_.]+$/g, "");
  return "ftai/" + (slug || "worktree");
}
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
// 文案里的 {branch} 换成分支 chip；没有该占位的文案原样输出。
const BRANCH_SLOT = "\u0000";
function withBranchChip(text: string, chip: ReactNode) {
  const [before, ...after] = text.split(BRANCH_SLOT);
  return after.length ? (
    <>
      {before}
      {chip}
      {after.join("")}
    </>
  ) : (
    text
  );
}
export function WorktreeHandoff({ sessionId }: { sessionId: string }) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    worktrees = app.worktrees,
    session = useStore(app.workspace.store, (s) => s.sessions.get(sessionId)),
    projects = useStore(app.workspace.store, (s) => s.projects),
    runtime = useStore(app.chat.store, (s) => s.sessions.get(sessionId)),
    operation = useStore(worktrees?.store ?? empty),
    occupied = useStore(app.workspace.store, (s) =>
      s.operatingSessionIds.has(sessionId),
    ),
    settingUp = useStore(app.workspace.store, (s) =>
      s.settingUpWorktreeIds.has(sessionId),
    );
  const [open, setOpen] = useState(false),
    [menu, setMenu] = useState(false),
    [tip, setTip] = useState(false),
    [loading, setLoading] = useState(false),
    [eligible, setEligible] = useState<WorktreeEligibility | null>(null),
    // 菜单里资格检查失败的原因；有它时「创建工作树」的禁用提示给原因，而不是「还没有提交」。
    [eligibleFailure, setEligibleFailure] = useState(""),
    [targets, setTargets] = useState<WorktreeHandoffTargets | null>(null),
    [target, setTarget] = useState(""),
    [branch, setBranch] = useState(""),
    [include, setInclude] = useState(true),
    [branches, setBranches] = useState<string[]>([]),
    [release, setRelease] = useState(""),
    [inspection, setInspection] = useState<WorktreeHandoffPreflight | null>(
      null,
    ),
    [checking, setChecking] = useState(false),
    [creating, setCreating] = useState(false),
    // 读取阶段（资格、目标、源问题、释放分支、创建异常）与目标检查的错误分开记，
    // 重新检查目标不会冲掉读取阶段的结论；两者都有时先显示读取阶段的。
    [loadError, setLoadError] = useState(""),
    [checkError, setCheckError] = useState(""),
    [reload, setReload] = useState(0),
    [recheck, setRecheck] = useState(0),
    request = useRef(0);
  const mode = worktreeHandoffMode(session),
    path = worktreeHandoffProjectPath(session, [...projects]),
    identity = JSON.stringify([
      sessionId,
      path,
      session?.worktree?.id,
      session?.worktree?.activeWorkspace,
    ]),
    active = worktreeActiveWorkspace(session),
    busy =
      !!runtime?.running ||
      !!runtime?.queue.running ||
      app.sending.isOccupied(sessionId) ||
      occupied;
  function describe(error: unknown) {
    return error instanceof WorktreeError
      ? worktreeHandoffFailureMessage(t, {
          code: error.code,
          detail: error.detail,
          stage: error.stage,
          issue: error.issue,
          rollback: error.rollback,
        })
      : t("worktree.handoff.errors.unknownWithDetail", {
          code: "worktree_handoff_unknown",
          detail: errorText(error),
        });
  }
  useEffect(() => {
    setOpen(false);
    setMenu(false);
    setCreating(false);
    setTargets(null);
    setEligible(null);
    request.current++;
  }, [identity]);
  useEffect(() => {
    if (!worktrees || !menu || mode !== "create" || !path) return;
    let valid = true;
    setEligible(null);
    setEligibleFailure("");
    void worktrees
      .eligibility(path)
      .then((value) => {
        if (valid) setEligible(value);
      })
      .catch((e) => {
        if (valid) setEligibleFailure(errorText(e));
      });
    return () => {
      valid = false;
    };
  }, [worktrees, menu, mode, path]);
  useEffect(() => {
    const version = ++request.current;
    if (!open || !worktrees) return;
    setLoading(true);
    setLoadError("");
    setCheckError("");
    setInspection(null);
    setTargets(null);
    setTarget("");
    setBranches([]);
    setRelease("");
    if (mode === "create") {
      setEligible(null);
      setBranch(defaultBranch(session?.title ?? ""));
      setInclude(true);
      void worktrees
        .eligibility(path)
        .then((value) => {
          if (version !== request.current) return;
          setEligible(value);
          if (!value.isRepository || !value.hasCommits || !value.currentBranch)
            setLoadError(t("worktree.noCommitsYet"));
        })
        .catch((e) => {
          if (version === request.current) setLoadError(errorText(e));
        })
        .finally(() => {
          if (version === request.current) setLoading(false);
        });
    } else {
      // 两路并行读取；失败各自换成提示文字：目标沿用交接错误文案，分支读取直接给原始原因。
      void Promise.all([
        worktrees
          .targets(sessionId)
          .catch((e) => Promise.reject(describe(e))),
        mode === "toManaged" && active.kind === "local"
          ? worktrees
              .branches(active.path)
              .catch((e) => Promise.reject(errorText(e)))
          : Promise.resolve(null),
      ])
        .then(([result, options]) => {
          if (version !== request.current) return;
          setTargets(result);
          const available = result.targets.filter((x) => x.available),
            preferred =
              mode === "toManaged"
                ? result.targets[0]
                : available.find((x) => x.workspace.isMain) ??
                  available[0] ??
                  result.targets.find((x) => x.workspace.isMain) ??
                  result.targets[0];
          setTarget(preferred?.workspace.path ?? "");
          let problem = result.sourceIssue
            ? worktreeHandoffIssueMessage(t, result.sourceIssue)
            : "";
          if (options) {
            // 任务分支即将被托管工作树占用，不能同时作为本地工作空间的释放位置。
            const choices = options.localBranches.filter(
              (x) => x !== session?.worktree?.branch,
            );
            setBranches(choices);
            const previous =
              active.kind === "local" &&
              active.displacedCheckout.kind === "branch"
                ? active.displacedCheckout.branch
                : "";
            setRelease(
              choices.includes(previous)
                ? previous
                : choices.includes(options.defaultBranch ?? "")
                  ? options.defaultBranch!
                  : choices[0] ?? "",
            );
            if (!choices.length && !problem)
              problem = t("worktree.handoff.toManaged.noReleaseBranches");
          }
          setLoadError(problem);
        })
        .catch((message: string) => {
          if (version === request.current) setLoadError(message);
        })
        .finally(() => {
          if (version === request.current) setLoading(false);
        });
    }
    return () => {
      request.current++;
    };
  }, [open, identity, worktrees, reload]);
  useEffect(() => {
    if (
      !open ||
      !worktrees ||
      mode === "create" ||
      loading ||
      !target ||
      (mode === "toManaged" && !release)
    )
      return;
    let current = true;
    setInspection(null);
    setChecking(true);
    setCheckError("");
    const releaseCheckout: WorktreeDisplacedCheckout | undefined =
      mode === "toManaged" ? { kind: "branch", branch: release } : undefined;
    void worktrees
      .preflight(sessionId, target, releaseCheckout)
      .then((value) => {
        if (!current) return;
        setInspection(value);
        // 深层问题只阻止执行、不锁死候选：标在该目标上，现场修好后可原位重试。
        setTargets((list) =>
          list && {
            ...list,
            targets: list.targets.map((item) =>
              item.workspace.path === target
                ? { ...item, available: value.ready, issue: value.issue }
                : item,
            ),
          },
        );
        if (value.issue)
          setCheckError(worktreeHandoffIssueMessage(t, value.issue));
      })
      .catch((e) => {
        if (current) setCheckError(describe(e));
      })
      .finally(() => {
        if (current) setChecking(false);
      });
    return () => {
      current = false;
    };
  }, [open, worktrees, mode, loading, target, release, sessionId, recheck]);
  if (
    !worktrees ||
    !worktreeHandoffEntryVisible({
      isChatView: true,
      session,
      projects: [...projects],
      isStreaming: !!runtime?.running,
    })
  )
    return null;
  // 交接进行中，或工作树设置中、创建失败待重试，都转圈并禁用。
  const running =
      operation.pending.has(sessionId) ||
      settingUp ||
      !!session?.worktreeCreationFailure;
  const disabled = worktreeHandoffEntryDisabled({
    session,
    isBusy: busy,
    isHandoffRunning: running,
  });
  const menuOptions = worktreeHandoffMenuOptions({
    mode,
    canCreate: !!eligible?.hasCommits && !!eligible.currentBranch,
  });
  const createReady = !!(
      eligible?.isRepository &&
      eligible.hasCommits &&
      eligible.currentBranch
    ),
    name = branch.trim(),
    validation = !name
      ? t("worktree.handoff.firstBind.branchRequired")
      : name.endsWith("/")
        ? t("worktree.branchNameEndSlash")
        : /\s/.test(name)
          ? t("worktree.branchNameNoSpaces")
          : "",
    error = loadError || checkError,
    canExecute =
      !loading &&
      !checking &&
      !creating &&
      !error &&
      !busy &&
      (mode === "create"
        ? !validation && createReady
        : inspection?.ready === true);
  const selected =
    targets?.targets.find((item) => item.workspace.path === target) ?? null;
  function workspaceLabel(workspace: WorktreeHandoffWorkspace) {
    if (workspace.isManaged) return session?.worktree?.id || workspace.name;
    return (
      workspace.name ||
      workspace.path.split("/").filter(Boolean).pop() ||
      t("worktree.handoff.localWorkspace")
    );
  }
  function changeOpen(next: boolean) {
    // 创建期间对话框锁定，完成或失败后才放开。
    if (!next && creating) return;
    setOpen(next);
  }
  async function execute() {
    if (!canExecute || !worktrees) return;
    if (mode === "create") {
      const version = request.current;
      setCreating(true);
      const ok = await worktrees.create(
        sessionId,
        eligible!.currentBranch!,
        include,
        name,
      );
      // 绑定成功会换 identity，弹窗已随之重置；这里只收尾仍是本轮的结果。
      if (version !== request.current) return;
      setCreating(false);
      // 创建失败由会话上的持久失败卡接手；只有异常留在弹窗里显示并可重试。
      const failure = ok
        ? undefined
        : worktrees.store.getState().errors.get(sessionId);
      if (failure) setLoadError(errorText(failure));
      else setOpen(false);
      return;
    }
    // 选择器只负责确认目标；执行进度从这一刻起进入聊天里的持久里程碑。
    setOpen(false);
    const ok = await worktrees.handoff(
      sessionId,
      target,
      mode === "toManaged" ? { kind: "branch", branch: release } : undefined,
    );
    if (ok) return;
    const failure = worktrees.store.getState().errors.get(sessionId);
    // 已写进交接事务的失败由恢复卡片展示，预检未通过已在里程碑里，不重复弹提示。
    if (
      failure &&
      !app.workspace.store.getState().sessions.get(sessionId)?.worktree?.handoff
        ?.failure &&
      !(
        failure instanceof WorktreeError &&
        failure.code === "worktree_handoff_preflight_failed"
      )
    )
      app.foundation.notices.showNotice("error", describe(failure));
  }
  const status =
    loading || checking || creating
      ? t(
          creating
            ? "worktree.handoff.firstBind.creating"
            : loading
              ? mode === "create"
                ? "worktree.handoff.firstBind.loading"
                : "worktree.handoff.loadingTargets"
              : "worktree.handoff.checkingTarget",
        )
      : "";
  const chip = <Badge>{session?.worktree?.branch ?? ""}</Badge>;
  return (
    <>
      <DropdownMenu
        open={menu}
        onOpenChange={(next) => {
          setMenu(next);
          if (next) setTip(false);
        }}
      >
        {/* 提示挂在外层 span 上：禁用的按钮不响应指针，提示仍能出现；菜单展开时收起。 */}
        <Tooltip open={tip && !menu} onOpenChange={setTip}>
          <TooltipTrigger asChild>
            <span className="window-no-drag inline-flex">
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="icon-button-tertiary"
                  disabled={disabled}
                  aria-label={t("worktree.handoff.menu.trigger")}
                >
                  {running ? <Spinner /> : <IconArrowFork />}
                </Button>
              </DropdownMenuTrigger>
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t("worktree.handoff.menu.trigger")}
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          side="bottom"
          sideOffset={6}
          className="w-56"
        >
          <DropdownMenuLabel>{t("worktree.handoff.menu.label")}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={menuOptions.find((option) => option.checked)?.kind ?? ""}
          >
          {menuOptions.map((option) => {
            const Icon =
              option.kind === "local" ? IconDeviceLaptop : IconArrowFork;
            const item = (
              <DropdownMenuRadioItem
                key={option.kind}
                value={option.kind}
                disabled={!option.enabled}
                onSelect={() => {
                  // 选中项就是当前位置，点它无事可做。
                  if (!option.checked) setOpen(true);
                }}
              >
                <Icon />
                <span className="flex-1">
                  {t(
                    "worktree.handoff.menu." +
                      (option.kind === "local"
                        ? "local"
                        : mode === "create"
                          ? "createWorktree"
                          : "worktree"),
                  )}
                </span>
              </DropdownMenuRadioItem>
            );
            // 只有点不动时提示才有信息量；禁用项不响应指针，悬停落在外层 span 上。
            return option.enabled ? (
              item
            ) : (
              <Tooltip key={option.kind}>
                <TooltipTrigger asChild>
                  <span className="block">{item}</span>
                </TooltipTrigger>
                <TooltipContent side="left">
                  {eligibleFailure || t("worktree.noCommitsYet")}
                </TooltipContent>
              </Tooltip>
            );
          })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {/* 非模态：标题栏可继续拖动；外点不关闭，避免丢掉已填的分支名。 */}
      <Dialog open={open} modal={false} onOpenChange={changeOpen}>
        <DialogContent
          className="gap-5"
          hideClose={creating}
          // 对话框从菜单项打开，菜单关闭会把焦点还给入口按钮；这里不先抢一次焦点，
          // 否则入口按钮继承程序聚焦的键盘焦点框，分支名也会被全选。
          onOpenAutoFocus={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogHeader className="gap-y-3 pr-8">
            <div className="flex size-10 items-center justify-center text-foreground">
              {creating ? (
                <Spinner size="md" />
              ) : (
                <IconArrowsLeftRight className="size-5" />
              )}
            </div>
            <DialogTitle className="text-xl">
              {t(
                mode === "toLocal"
                  ? "worktree.handoff.toLocal.title"
                  : "worktree.handoff.toWorktree.title",
              )}
            </DialogTitle>
            <DialogDescription className="text-sm leading-6">
              {withBranchChip(
                t(
                  mode === "create"
                    ? "worktree.handoff.firstBind.description"
                    : mode === "toLocal"
                      ? "worktree.handoff.toLocal.description"
                      : "worktree.handoff.toManaged.description",
                  { branch: BRANCH_SLOT },
                ),
                chip,
              )}
            </DialogDescription>
          </DialogHeader>
          {mode === "create" ? (
            <div className="space-y-2">
              <label
                htmlFor="worktree-handoff-branch"
                className="text-sm font-medium text-foreground"
              >
                {t("worktree.handoff.firstBind.branchLabel")}
              </label>
              <Input
                id="worktree-handoff-branch"
                value={branch}
                disabled={loading || creating}
                aria-invalid={!!validation}
                onChange={(e) => setBranch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  void execute();
                }}
              />
              {branch && validation && (
                <p className="text-xs text-destructive" role="alert">
                  {validation}
                </p>
              )}
              {createReady && (
                <>
                  <p className="text-xs text-muted-foreground">
                    {t("worktree.handoff.firstBind.baseBranch", {
                      branch: eligible?.currentBranch,
                    })}
                  </p>
                  <RadioGroup
                    className="pt-1"
                    value={String(include)}
                    disabled={creating}
                    aria-label={t("worktree.handoff.firstBind.changeMode")}
                    onValueChange={(value) => setInclude(value === "true")}
                  >
                    {[true, false].map((value) => (
                      <RadioGroupItem key={String(value)} value={String(value)}>
                        <span className="block font-medium text-foreground">
                          {t(
                            value
                              ? "worktree.handoff.firstBind.withChanges"
                              : "worktree.handoff.firstBind.withoutChanges",
                          )}
                        </span>
                        <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                          {t(
                            value
                              ? "worktree.handoff.firstBind.withChangesDescription"
                              : "worktree.handoff.firstBind.withoutChangesDescription",
                          )}
                        </span>
                      </RadioGroupItem>
                    ))}
                  </RadioGroup>
                </>
              )}
            </div>
          ) : mode === "toLocal" ? (
            <div className="space-y-2">
              <label
                htmlFor="worktree-handoff-target"
                className="text-sm font-medium text-foreground"
              >
                {t("worktree.handoff.toLocal.targetLabel")}
              </label>
              <TargetPicker
                id="worktree-handoff-target"
                targets={targets}
                value={target}
                loading={loading}
                disabled={loading || !!loadError}
                label={workspaceLabel}
                onSelect={setTarget}
              />
              {selected && (
                <p className="select-text break-all text-xs leading-4 text-muted-foreground">
                  {selected.workspace.path}
                </p>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">
                {t("worktree.handoff.toManaged.releaseLabel")}
              </span>
              <Select
                value={release}
                options={branches.map((value) => ({ value, label: value }))}
                className="min-w-32 max-w-64 flex-1"
                disabled={loading || !branches.length}
                aria-label={t("worktree.handoff.toManaged.releaseLabel")}
                onValueChange={setRelease}
              />
            </div>
          )}
          {status ? (
            <div
              className="flex items-center gap-2 text-xs text-muted-foreground"
              role="status"
            >
              <Spinner />
              {status}
            </div>
          ) : error ? (
            <Notice
              tone="danger"
              title={error}
              action={
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    loadError
                      ? setReload((v) => v + 1)
                      : setRecheck((v) => v + 1)
                  }
                >
                  {t("common.retry")}
                </Button>
              }
            />
          ) : (
            mode !== "create" &&
            targets?.targets.length === 0 && (
              <p className="text-xs text-muted-foreground">
                {t("worktree.handoff.noTargets")}
              </p>
            )
          )}
          {/* 底部只有一个全宽主操作，关闭交给右上角与 Esc（UI-STYLE-GUIDE「Button 档位」）。 */}
          <Button
            size="lg"
            className="w-full"
            disabled={!canExecute}
            onClick={() => void execute()}
          >
            {creating && <Spinner />}
            {t(
              creating
                ? "worktree.handoff.firstBind.creating"
                : "worktree.handoff.confirm",
            )}
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
/** 转回本地时的目标选择：可搜索的组合框，候选带图标、路径与不可用原因。 */
function TargetPicker({
  id,
  targets,
  value,
  loading,
  disabled,
  label,
  onSelect,
}: {
  /** 触发按钮的 id，供外部 label 关联。 */
  id: string;
  targets: WorktreeHandoffTargets | null;
  value: string;
  loading: boolean;
  disabled: boolean;
  label(workspace: WorktreeHandoffWorkspace): string;
  onSelect(path: string): void;
}) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false),
    [query, setQuery] = useState("");
  const items = targets?.targets ?? [],
    selected = items.find((item) => item.workspace.path === value),
    keyword = query.trim().toLowerCase(),
    // 名称、路径之外也能按分支与提交搜到。
    filtered = items.filter((item) =>
      [
        label(item.workspace),
        item.workspace.name,
        item.workspace.path,
        item.workspace.branch,
        item.workspace.head,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(keyword),
    );
  const toggle = (next: boolean) => {
    setOpen(next);
    setQuery("");
    combobox.reset();
  };
  const choose = (path: string) => {
    toggle(false);
    onSelect(path);
  };
  // 打开时高亮已选的工作空间，改检索词后高亮第一项。
  const combobox = useComboboxHighlight({
    ids: filtered.map((item) => item.workspace.path),
    initial: keyword ? null : value,
    onChoose: choose,
    onClose: () => toggle(false),
  });
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          id={id}
          variant="outline"
          className="w-full justify-between"
          aria-label={t("worktree.handoff.selectTarget")}
        >
          <span className="min-w-0 truncate text-left">
            {selected
              ? label(selected.workspace)
              : t("worktree.handoff.selectTarget")}
          </span>
          {loading ? <Spinner /> : <IconChevronDown />}
        </Button>
      </PopoverTrigger>
      {/* 检索行固定，只有结果区滚动。 */}
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={4}
        className="w-(--radix-popover-trigger-width) min-w-96 overflow-hidden"
      >
        <div className="flex h-9 items-center gap-2 border-b border-border">
          <IconSearch className="size-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            {...combobox.inputProps}
            value={query}
            aria-label={t("worktree.handoff.searchTargets")}
            placeholder={t("worktree.handoff.searchTargets")}
            className="min-w-0 flex-1 border-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              setQuery(event.target.value);
              combobox.reset();
            }}
          />
        </div>
        {/* 按下不抢走检索框的焦点，点选与滚动条拖动都在框外完成。 */}
        <div
          id={combobox.listId}
          role="listbox"
          className="max-h-72 overflow-y-auto p-1"
          onMouseDown={(event) => event.preventDefault()}
        >
          {filtered.length ? (
            filtered.map((item) => (
              <div
                key={item.workspace.path}
                id={combobox.optionId(item.workspace.path)}
                role="option"
                aria-selected={item.workspace.path === value}
                data-highlighted={
                  combobox.highlighted === item.workspace.path
                    ? ""
                    : undefined
                }
                className="soft-ring relative flex cursor-default select-none items-start gap-2 rounded-md px-2 py-1.5 text-sm data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[highlighted]:soft-ring-active"
                onPointerMove={() => combobox.hover(item.workspace.path)}
                onClick={() => choose(item.workspace.path)}
              >
                {item.workspace.isMain ? (
                  <IconDeviceLaptop className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <IconGitBranch className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-foreground">
                    {label(item.workspace)}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {item.workspace.path}
                  </p>
                  {item.issue && (
                    <p className="mt-0.5 whitespace-normal text-xs leading-4 text-destructive">
                      {worktreeHandoffIssueMessage(t, item.issue)}
                    </p>
                  )}
                </div>
                {item.workspace.path === value && (
                  <IconCheck className="mt-0.5 size-4 shrink-0 text-foreground" />
                )}
              </div>
            ))
          ) : (
            <p className="px-3 py-5 text-center text-xs text-muted-foreground">
              {t("worktree.handoff.noMatchingTargets")}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function WorktreeRecovery({ sessionId }: { sessionId: string }) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    session = useStore(app.workspace.store, (s) => s.sessions.get(sessionId)),
    state = useStore(app.worktrees?.store ?? empty),
    transaction = session?.worktree?.handoff;
  // 只有留下失败记录的交接才需要用户恢复；进行中的交接由聊天里的里程碑展示。
  if (!transaction?.failure) return null;
  const retrying = state.pending.has(sessionId);
  async function retry() {
    const worktrees = app.worktrees;
    if (!worktrees || retrying) return;
    const transactionId = transaction!.id;
    // 失败时 store 会把本次原因写回 transaction.failure，卡片原位更新。
    if (!(await worktrees.recover(sessionId))) return;
    // 恢复的结局（完成或回到交接前）记在这次交接的里程碑上。
    const note = app.workspace.messages
      .get(sessionId)
      .find(
        (m) =>
          m.systemNote?.kind === "worktreeHandoff" &&
          m.systemNote.handoff.transactionId === transactionId,
      )?.systemNote;
    // 卡片挂在输入框上方，恢复结果的提示走 page 模式。
    app.foundation.notices.showNotice(
      "success",
      t(
        note?.kind === "worktreeHandoff" && note.handoff.status === "rolledBack"
          ? "worktree.handoff.recoveryRolledBackNotice"
          : "worktree.handoff.recoveryCompletedNotice",
      ),
      { page: true },
    );
  }
  return (
    <Notice
      tone="danger"
      className="mb-2"
      title={t("worktree.handoff.recoveryCardTitle")}
      action={
        <Button size="xs" disabled={retrying} onClick={() => void retry()}>
          {retrying && <Spinner />}
          {t(
            retrying
              ? "worktree.handoff.retryingRecovery"
              : "worktree.handoff.retryRecovery",
          )}
        </Button>
      }
    >
      <p>{t("worktree.handoff.recoveryCardDescription")}</p>
      <p className="mt-1 break-words text-destructive">
        {worktreeHandoffFailureMessage(t, transaction.failure)}
      </p>
    </Notice>
  );
}
type MilestoneStep = "changes" | "release" | "checkout" | "apply" | "move";
// 宿主的细粒度阶段归并成用户能理解的五步（不移动改动时没有「应用」）。
const MILESTONE_STEPS: Record<MilestoneStep, WorktreeHandoffMilestoneStage[]> =
  {
    changes: ["preflight", "captureSource"],
    release: ["clearSource", "releaseSource"],
    checkout: ["checkoutTarget"],
    apply: ["applyTarget"],
    move: ["verifyResult", "commitSession"],
  };
/** 交接失败或正在恢复：两者对用户都是「停在出错处」。 */
const isFailing = (status: WorktreeHandoffMilestone["status"]) =>
  status === "failed" || status === "recovering";
type StepState = "completed" | "running" | "failed" | "waiting";
function milestoneStepState(
  value: WorktreeHandoffMilestone,
  step: MilestoneStep,
): StepState {
  if (value.status === "completed") return "completed";
  const stages = MILESTONE_STEPS[step];
  if (stages.every((stage) => value.completedStages.includes(stage)))
    return "completed";
  if (stages.includes(value.currentStage))
    return isFailing(value.status) ? "failed" : "running";
  return "waiting";
}
/** 进度图标：转圈、出错、完成各一种，其余状态（等待、已回滚）由调用方给图标。 */
function StatusIcon({
  state,
  idle,
  className,
}: {
  state: StepState | "idle";
  idle: ReactNode;
  className?: string;
}) {
  if (state === "running") return <Spinner className={className} />;
  if (state === "failed")
    return <IconAlertCircle className={cn("size-3.5 shrink-0 text-destructive", className)} />;
  if (state === "completed")
    return <IconCheck className={cn("size-3.5 shrink-0 text-success", className)} />;
  return idle;
}
export function HandoffMilestone({
  value,
}: {
  value: WorktreeHandoffMilestone;
}) {
  const { t } = useCoreMessages(),
    // 默认展开进行中与出错的交接；用户手动切换只对当前状态有效，状态一变就回到默认。
    [manual, setManual] = useState<{ status: string; open: boolean } | null>(
      null,
    ),
    open =
      manual?.status === value.status
        ? manual.open
        : value.status === "running" || isFailing(value.status);
  function workspaceLabel(workspace: WorktreeHandoffMilestoneWorkspace) {
    if (workspace.kind === "main") return t("worktree.handoff.localWorkspace");
    if (workspace.kind === "managed")
      return t("worktree.handoff.managedWorkspace");
    return workspace.branch || workspace.name;
  }
  const target = workspaceLabel(value.target);
  const title =
    value.status === "completed"
      ? t("worktree.handoff.milestone.completedTitle", { target })
      : value.status === "failed"
        ? t("worktree.handoff.milestone.failedTitle")
        : value.status === "recovering"
          ? t("worktree.handoff.milestone.recoveryTitle")
          : value.status === "rolledBack"
            ? t("worktree.handoff.milestone.rolledBackTitle")
            : t("worktree.handoff.milestone.runningTitle", { target });
  const steps: { id: MilestoneStep; label: string }[] = [
    {
      id: "changes",
      label: t(
        value.movedChanges
          ? "worktree.handoff.completion.capturedChanges"
          : "worktree.handoff.completion.checkedChanges",
      ),
    },
    {
      id: "release",
      label: t("worktree.handoff.completion.releasedSource", {
        source: workspaceLabel(value.source),
      }),
    },
    {
      id: "checkout",
      label: t("worktree.handoff.completion.checkedOutTarget", {
        target,
        branch: value.taskBranch,
      }),
    },
    ...(value.movedChanges
      ? [
          {
            id: "apply" as const,
            label: t("worktree.handoff.completion.appliedChanges", { target }),
          },
        ]
      : []),
    {
      id: "move",
      label: t("worktree.handoff.completion.movedChat", { target }),
    },
  ];
  return (
    <div className="pb-2 pt-3">
      <button
        type="button"
        className="focus-ring flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
        aria-expanded={open}
        aria-label={t("worktree.handoff.milestone.toggle")}
        onClick={() => setManual({ status: value.status, open: !open })}
      >
        <StatusIcon
          state={
            value.status === "running"
              ? "running"
              : isFailing(value.status)
                ? "failed"
                : value.status === "completed"
                  ? "completed"
                  : "idle"
          }
          idle={<IconArrowFork className="size-3.5 shrink-0" />}
        />
        <span>{title}</span>
        <IconChevronDown
          className={cn("size-3 shrink-0", !open && "-rotate-90")}
        />
      </button>
      {open && (
        <div className="surface-card mt-2 space-y-2 rounded-surface px-3 py-2.5 text-xs leading-5 text-muted-foreground">
          {value.status === "rolledBack" ? (
            <p>{t("worktree.handoff.milestone.rolledBackDescription")}</p>
          ) : (
            steps.map((step) => {
              const state = milestoneStepState(value, step.id);
              return (
                <div key={step.id} className="flex items-start gap-2">
                  <StatusIcon
                    state={state}
                    className="mt-1"
                    idle={<IconCircle className="mt-1 size-3.5 shrink-0 text-tertiary" />}
                  />
                  <span className={cn(state === "failed" && "text-destructive")}>
                    {step.label}
                  </span>
                </div>
              );
            })
          )}
          {value.failure && (
            <p className="break-words text-destructive">
              {worktreeHandoffFailureMessage(t, value.failure)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
/**
 * 启动期孤儿工作树提示：干净的已自动回收，剩下的只能由用户在设置的工作树页决定去留。
 * 每次启动只弹一次，选「稍后」就不再打扰。
 */
export function OrphanWorktrees() {
  const app = useApplication(),
    shell = useShell(),
    { t } = useCoreMessages(),
    state = useStore(app.worktrees?.store ?? empty);
  if (!state.orphanNotice) return null;
  return (
    <Confirmation
      title={t("worktree.orphanNoticeTitle")}
      description={t(
        "worktree.orphanNoticeDescription",
        { count: state.orphans.length },
        state.orphans.length,
      )}
      action={t("worktree.orphanNoticeConfirm")}
      cancelText={t("worktree.orphanNoticeCancel")}
      onClose={() => app.worktrees?.dismissOrphans()}
      onConfirm={() => {
        app.worktrees?.dismissOrphans();
        shell.openSettings("worktrees");
      }}
    />
  );
}
