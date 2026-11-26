import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useStore } from "zustand";
import {
  IconAlertCircle,
  IconChevronDown,
  IconFolderPlus,
  IconGitBranch,
  IconLink,
  IconLoader2,
  IconPlus,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { capabilityError } from "@/stores/react/capabilities";
import { pluginDisplayName } from "@/lib/plugin-presentation";
import { skillDisplayName } from "@/lib/skill-presentation";
import { cn } from "@/lib/utils";
import type {
  PackInstallResult,
  PackInstallSource,
} from "@/services/plugin.service";
import type { SkillInstallSource } from "@/services/skill.service";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/Dialog";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../ui/DropdownMenu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { Confirmation, useCapabilities } from "./common";

type Conflict = Extract<PackInstallResult, { conflict: unknown }>["conflict"];

/** 手动安装入口：能力包与技能各一套。 */
export function Install({ skill = false }: { skill?: boolean }) {
  return skill ? <SkillInstall /> : <PackInstall />;
}

function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

function isHttpsUrl(value: string) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 能力包：来源确认叠在远程弹窗之上，确认后远程弹窗的按钮显示检查中；同名冲突另开选择框。
 * 安装进行中弹窗不可关闭，不提供中途取消。
 */
function PackInstall() {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    busy = useStore(cap.store, (state) => state.busy.has("install:pack")),
    mounted = useMounted(),
    urlId = useId(),
    refId = useId();
  const [remoteType, setRemoteType] = useState<"git" | "url" | null>(null),
    [url, setUrl] = useState(""),
    [ref, setRef] = useState(""),
    [remoteError, setRemoteError] = useState("");
  const [trust, setTrust] = useState<PackInstallSource | null>(null),
    [phase, setPhase] = useState<"checking" | "installing" | null>(null);
  const [pending, setPending] = useState<{
      source: PackInstallSource;
      conflict: Conflict;
    } | null>(null),
    [target, setTarget] = useState(""),
    [resolving, setResolving] = useState<
      "installCopy" | "updateExisting" | null
    >(null);
  const notice = app.foundation.notices.showNotice;
  async function install(source: PackInstallSource) {
    setPhase("checking");
    try {
      const result = await cap.installPack(source);
      // 另一项能力包安装正占用时状态层直接返回，不算成功也不算失败。
      if (!mounted.current || !result) return;
      setRemoteType(null);
      if ("conflict" in result) {
        setPending({ source, conflict: result.conflict });
        setTarget(result.conflict.candidates[0]?.id ?? "");
        return;
      }
      notice("success", t("settings.pluginSettings.installedNotice"));
    } catch (error) {
      if (mounted.current) notice("error", capabilityError(error, t));
    } finally {
      if (mounted.current) setPhase(null);
    }
  }
  async function local() {
    try {
      const path = await cap.services.chooseDirectory(
        t("settings.pluginSettings.chooseFolder"),
      );
      if (path && mounted.current) setTrust({ type: "local", path });
    } catch (error) {
      if (mounted.current) notice("error", capabilityError(error, t));
    }
  }
  function openRemote(type: "git" | "url") {
    setRemoteType(type);
    setUrl("");
    setRef("");
    setRemoteError("");
  }
  function closeRemote() {
    if (busy) return;
    setRemoteType(null);
    setRemoteError("");
  }
  function submit(event?: FormEvent) {
    event?.preventDefault();
    const address = url.trim(),
      gitRef = ref.trim();
    setRemoteError("");
    if (!remoteType || !address) {
      setRemoteError(t("settings.pluginSettings.addressRequired"));
      return;
    }
    if (remoteType === "url" && !isHttpsUrl(address)) {
      setRemoteError(t("settings.pluginSettings.httpsRequired"));
      return;
    }
    setTrust(
      remoteType === "git"
        ? { type: "git", url: address, ...(gitRef ? { ref: gitRef } : {}) }
        : { type: "url", url: address },
    );
  }
  function closeConflict() {
    if (busy) return;
    setPending(null);
    setTarget("");
  }
  async function resolve(action: "installCopy" | "updateExisting") {
    if (!pending) return;
    const id = target || pending.conflict.candidates[0]?.id;
    setPhase("installing");
    setResolving(action);
    try {
      const result = await cap.installPack(pending.source, {
        conflictAction: action,
        ...(action === "updateExisting" && id ? { target: id } : {}),
      });
      if (!mounted.current || !result) return;
      if ("conflict" in result)
        throw new Error(t("settings.pluginSettings.installNoResult"));
      setPending(null);
      setTarget("");
      notice(
        "success",
        t(
          action === "updateExisting"
            ? "settings.pluginSettings.updatedNotice"
            : "settings.pluginSettings.copyInstalled",
          { name: pluginDisplayName(result.pack, t) },
        ),
      );
    } catch (error) {
      if (mounted.current) notice("error", capabilityError(error, t));
    } finally {
      if (mounted.current) {
        setPhase(null);
        setResolving(null);
      }
    }
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="sm"
            className="h-8.5 shrink-0 cursor-pointer gap-1 rounded-full bg-foreground px-3.5 text-xs font-medium text-background shadow-xs hover:bg-foreground/90"
            disabled={busy}
          >
            {busy && <IconLoader2 className="size-3.5 animate-spin" />}
            <span>{t("common.add")}</span>
            <IconChevronDown className="size-3.5 opacity-70" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          <DropdownMenuItem onSelect={() => void local()}>
            <IconFolderPlus className="mr-1.5 size-4" />
            {t("settings.pluginSettings.installLocal")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => openRemote("git")}>
            <IconGitBranch className="mr-1.5 size-4" />
            {t("settings.pluginSettings.installGit")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => openRemote("url")}>
            <IconLink className="mr-1.5 size-4" />
            {t("settings.pluginSettings.installUrl")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={remoteType !== null}
        onOpenChange={(open) => {
          if (!open) closeRemote();
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t(
                remoteType === "git"
                  ? "settings.pluginSettings.installGit"
                  : "settings.pluginSettings.installUrl",
              )}
            </DialogTitle>
            <DialogDescription>
              {t(
                remoteType === "git"
                  ? "settings.pluginSettings.gitDescription"
                  : "settings.pluginSettings.urlDescription",
              )}
            </DialogDescription>
          </DialogHeader>
          <form className="grid gap-4" onSubmit={submit}>
            <label className="grid gap-1.5 text-sm" htmlFor={urlId}>
              <span className="font-medium">
                {t(
                  remoteType === "git"
                    ? "settings.pluginSettings.repositoryAddress"
                    : "settings.pluginSettings.archiveUrl",
                )}
              </span>
              <Input
                id={urlId}
                value={url}
                type={remoteType === "url" ? "url" : "text"}
                placeholder={
                  remoteType === "git"
                    ? "https://github.com/example/plugin.git"
                    : "https://example.com/plugin.zip"
                }
                disabled={busy}
                autoComplete="off"
                onChange={(event) => {
                  setUrl(event.target.value);
                  setRemoteError("");
                }}
              />
            </label>
            {remoteType === "git" && (
              <label className="grid gap-1.5 text-sm" htmlFor={refId}>
                <span className="font-medium">
                  {t("settings.pluginSettings.gitRef")}{" "}
                  <span className="font-normal text-muted-foreground">
                    {t("settings.pluginSettings.optional")}
                  </span>
                </span>
                <Input
                  id={refId}
                  value={ref}
                  type="text"
                  placeholder={t("settings.pluginSettings.gitRefPlaceholder")}
                  disabled={busy}
                  autoComplete="off"
                  onChange={(event) => {
                    setRef(event.target.value);
                    setRemoteError("");
                  }}
                />
              </label>
            )}
            {remoteError && (
              <div
                role="alert"
                className="flex min-w-0 items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                <IconAlertCircle className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0 break-words">{remoteError}</span>
              </div>
            )}
          </form>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={closeRemote}>
              {t("common.cancel")}
            </Button>
            <Button disabled={busy} onClick={() => submit()}>
              {busy && <IconLoader2 className="size-4 animate-spin" />}
              {t(
                busy
                  ? phase === "checking"
                    ? "settings.pluginSettings.checking"
                    : "settings.pluginSettings.installing"
                  : "settings.pluginSettings.install",
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) closeConflict();
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("settings.pluginSettings.conflictTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("settings.pluginSettings.conflictDescription")}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            {(pending?.conflict.candidates ?? []).map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                aria-pressed={target === candidate.id}
                className={cn(
                  "min-w-0 rounded-lg border p-3 text-left",
                  target === candidate.id
                    ? "border-primary/60 bg-primary/5"
                    : "border-border/60 bg-muted/25 hover:bg-muted/45",
                )}
                onClick={() => setTarget(candidate.id)}
              >
                <div className="truncate text-sm font-medium">
                  {candidate.displayName}
                </div>
                <div className="mt-0.5 break-all text-xs text-muted-foreground">
                  {candidate.id}
                </div>
                {candidate.installedFrom?.source && (
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">
                    {candidate.installedFrom.source}
                  </div>
                )}
              </button>
            ))}
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="ghost" disabled={busy} onClick={closeConflict}>
              {t("settings.pluginSettings.skipInstall")}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void resolve("installCopy")}
            >
              {resolving === "installCopy" && (
                <IconLoader2 className="size-4 animate-spin" />
              )}
              {t(
                resolving === "installCopy"
                  ? "settings.pluginSettings.installing"
                  : "settings.pluginSettings.keepBoth",
              )}
            </Button>
            <Button
              disabled={busy || !target}
              onClick={() => void resolve("updateExisting")}
            >
              {resolving === "updateExisting" && (
                <IconLoader2 className="size-4 animate-spin" />
              )}
              {t(
                resolving === "updateExisting"
                  ? "settings.pluginSettings.replacing"
                  : "settings.pluginSettings.replaceSelected",
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {trust && (
        <Confirmation
          title={t("settings.pluginSettings.confirmInstall")}
          description={t("settings.pluginSettings.trustWarning", {
            source: trust.type === "local" ? trust.path : trust.url,
          })}
          action={t("settings.pluginSettings.continueInstall")}
          onClose={() => setTrust(null)}
          onConfirm={() => {
            const source = trust;
            setTrust(null);
            void install(source);
          }}
        />
      )}
    </>
  );
}

/** 技能：选目录或填写地址后直接安装，成功给出提示；安装中弹窗不可关闭。 */
function SkillInstall() {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    busy = useStore(cap.store, (state) => state.busy.has("install:skill")),
    mounted = useMounted(),
    urlId = useId(),
    refId = useId();
  const [remoteType, setRemoteType] = useState<"git" | "url" | null>(null),
    [url, setUrl] = useState(""),
    [ref, setRef] = useState(""),
    [remoteError, setRemoteError] = useState("");
  const notice = app.foundation.notices.showNotice;
  function failure(error: unknown) {
    return error instanceof Error
      ? capabilityError(error, t)
      : t("capabilityCenter.skills.installFailed");
  }
  /** 宿主返回 SKILL.md 的路径；刷新后的目录里按路径取显示名，取不到时用目录名。 */
  async function install(source: SkillInstallSource) {
    const path = await cap.installSkill(source);
    if (path === undefined) return false;
    const entry = cap.store
      .getState()
      .skills.find((item) => item.path === path);
    notice(
      "success",
      t("capabilityCenter.skills.installedNotice", {
        name: entry
          ? skillDisplayName({ ...entry, pluginId: entry.pack }, t)
          : path.split(/[\\/]/).slice(-2)[0] ?? "",
      }),
    );
    return true;
  }
  async function local() {
    try {
      const path = await cap.services.chooseDirectory(
        t("capabilityCenter.skills.chooseFolder"),
      );
      if (!path || !mounted.current) return;
      await install({ type: "local", path });
    } catch (error) {
      if (mounted.current) notice("error", failure(error));
    }
  }
  function openRemote(type: "git" | "url") {
    setRemoteType(type);
    setUrl("");
    setRef("");
    setRemoteError("");
  }
  function closeRemote() {
    if (busy) return;
    setRemoteType(null);
    setRemoteError("");
  }
  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const address = url.trim();
    if (!remoteType || !address) {
      setRemoteError(t("capabilityCenter.skills.sourceRequired"));
      return;
    }
    try {
      const gitRef = ref.trim();
      const done = await install(
        remoteType === "git"
          ? { type: "git", url: address, ...(gitRef ? { ref: gitRef } : {}) }
          : { type: "url", url: address },
      );
      if (done && mounted.current) setRemoteType(null);
    } catch (error) {
      if (mounted.current) notice("error", failure(error));
    }
  }
  return (
    <>
      <div className="flex items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex shrink-0">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="window-no-drag shrink-0"
                    aria-label={t("capabilityCenter.skills.installMenu")}
                    disabled={busy}
                  >
                    {busy ? (
                      <IconLoader2 className="size-5 animate-spin" />
                    ) : (
                      <IconPlus className="size-5" />
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => void local()}>
                    <IconFolderPlus />
                    {t("capabilityCenter.skills.installLocal")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => openRemote("git")}>
                    <IconGitBranch />
                    {t("capabilityCenter.skills.installGit")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => openRemote("url")}>
                    <IconLink />
                    {t("capabilityCenter.skills.installUrl")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          </TooltipTrigger>
          <TooltipContent side="top">
            {t("capabilityCenter.skills.installMenu")}
          </TooltipContent>
        </Tooltip>
      </div>
      <Dialog
        open={remoteType !== null}
        onOpenChange={(open) => {
          if (!open) closeRemote();
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {t(
                remoteType === "git"
                  ? "capabilityCenter.skills.installGit"
                  : "capabilityCenter.skills.installUrl",
              )}
            </DialogTitle>
            <DialogDescription>
              {t("capabilityCenter.skills.remoteDescription")}
            </DialogDescription>
          </DialogHeader>
          <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
            <div className="grid gap-1.5">
              <label className="text-sm font-medium" htmlFor={urlId}>
                {t("capabilityCenter.skills.sourceUrl")}
              </label>
              <Input
                id={urlId}
                value={url}
                autoComplete="off"
                placeholder={t("capabilityCenter.skills.sourceUrlPlaceholder")}
                onChange={(event) => setUrl(event.target.value)}
              />
            </div>
            {remoteType === "git" && (
              <div className="grid gap-1.5">
                <label className="text-sm font-medium" htmlFor={refId}>
                  {t("capabilityCenter.skills.gitRef")}
                </label>
                <Input
                  id={refId}
                  value={ref}
                  autoComplete="off"
                  placeholder={t("capabilityCenter.skills.gitRefPlaceholder")}
                  onChange={(event) => setRef(event.target.value)}
                />
              </div>
            )}
            {remoteError && (
              <p role="alert" className="text-sm text-destructive">
                {remoteError}
              </p>
            )}
          </form>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={closeRemote}>
              {t("common.cancel")}
            </Button>
            <Button disabled={busy} onClick={() => void submit()}>
              {busy && <IconLoader2 className="size-4 animate-spin" />}
              {t(
                busy
                  ? "capabilityCenter.skills.installing"
                  : "capabilityCenter.skills.install",
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
