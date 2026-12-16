import { useId, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  IconChevronDown,
  IconFolderPlus,
  IconGitBranch,
  IconLink,
  IconPlus,
  type TablerIcon,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { capabilityError } from "@/stores/react/capabilities";
import { pluginDisplayName } from "@/lib/plugin-presentation";
import { skillDisplayName } from "@/lib/skill-presentation";
import type {
  PackInstallResult,
  PackInstallSource,
} from "@/services/plugin.service";
import type { SkillInstallSource } from "@/services/skill.service";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Notice } from "../ui/Notice";
import { RadioGroup, RadioGroupItem } from "../ui/RadioGroup";
import { Spinner } from "../ui/Spinner";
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
import { Confirmation, useCapabilities } from "./common";

type Conflict = Extract<PackInstallResult, { conflict: unknown }>["conflict"];
type RemoteType = "git" | "url";

/** 手动安装入口：能力包与技能各一套。 */
export function Install({ skill = false }: { skill?: boolean }) {
  return skill ? <SkillInstall /> : <PackInstall />;
}

function isHttpsUrl(value: string) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** 远程来源表单的状态：类型为 null 表示弹窗关闭；输入变化即清除上一次的错误。 */
function useRemoteSource() {
  const [type, setType] = useState<RemoteType | null>(null),
    [url, setUrlValue] = useState(""),
    [ref, setRefValue] = useState(""),
    [error, setError] = useState("");
  return {
    type,
    url,
    ref,
    error,
    setError,
    open(next: RemoteType) {
      setType(next);
      setUrlValue("");
      setRefValue("");
      setError("");
    },
    dismiss() {
      setType(null);
      setError("");
    },
    setUrl(value: string) {
      setUrlValue(value);
      setError("");
    },
    setRef(value: string) {
      setRefValue(value);
      setError("");
    },
  };
}
type RemoteSource = ReturnType<typeof useRemoteSource>;

/** 由远程表单得到安装来源；git 的引用留空时不带 ref。 */
function remoteSource(type: RemoteType, url: string, ref: string) {
  return type === "git"
    ? ({ type, url, ...(ref ? { ref } : {}) } as const)
    : ({ type, url } as const);
}

/** 添加菜单：本地目录、Git 仓库、压缩包地址三个入口，能力包与技能共用。 */
function AddMenu({
  busy,
  label,
  items,
}: {
  busy: boolean;
  label?: string;
  items: readonly { icon: TablerIcon; text: string; onSelect(): void }[];
}) {
  const { t } = useCoreMessages();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button className="shrink-0" aria-label={label} disabled={busy}>
          {busy ? <Spinner /> : <IconPlus />}
          <span>{t("common.add")}</span>
          <IconChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {items.map(({ icon: Icon, text, onSelect }) => (
          <DropdownMenuItem key={text} onSelect={onSelect}>
            <Icon />
            {text}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 远程来源弹窗：Git 多一个可选的引用输入；安装进行中不可关闭。 */
function RemoteSourceDialog({
  form,
  busy,
  title,
  description,
  urlLabel,
  urlPlaceholder,
  refLabel,
  refPlaceholder,
  submitLabel,
  onSubmit,
}: {
  form: RemoteSource;
  busy: boolean;
  title: string;
  description: string;
  urlLabel: string;
  urlPlaceholder: string;
  refLabel: ReactNode;
  refPlaceholder: string;
  submitLabel: string;
  onSubmit(): void;
}) {
  const { t } = useCoreMessages(),
    urlId = useId(),
    refId = useId();
  return (
    <Dialog
      open={form.type !== null}
      onOpenChange={(open) => {
        if (!open && !busy) form.dismiss();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <label className="grid gap-1.5 text-sm" htmlFor={urlId}>
            <span className="font-medium">{urlLabel}</span>
            <Input
              id={urlId}
              value={form.url}
              type={form.type === "url" ? "url" : "text"}
              placeholder={urlPlaceholder}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => form.setUrl(event.target.value)}
            />
          </label>
          {form.type === "git" && (
            <label className="grid gap-1.5 text-sm" htmlFor={refId}>
              <span className="font-medium">{refLabel}</span>
              <Input
                id={refId}
                value={form.ref}
                type="text"
                placeholder={refPlaceholder}
                disabled={busy}
                autoComplete="off"
                onChange={(event) => form.setRef(event.target.value)}
              />
            </label>
          )}
          {form.error && <Notice tone="danger" title={form.error} />}
        </form>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={form.dismiss}>
            {t("common.cancel")}
          </Button>
          <Button disabled={busy} onClick={onSubmit}>
            {busy && <Spinner />}
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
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
    form = useRemoteSource();
  const [trust, setTrust] = useState<PackInstallSource | null>(null),
    [checking, setChecking] = useState(false);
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
    setChecking(true);
    try {
      const result = await cap.installPack(source);
      // 另一项能力包安装正占用时状态层直接返回，不算成功也不算失败。
      if (!result) return;
      form.dismiss();
      if ("conflict" in result) {
        setPending({ source, conflict: result.conflict });
        setTarget(result.conflict.candidates[0]?.id ?? "");
        return;
      }
      notice("success", t("settings.pluginSettings.installedNotice"));
    } catch (error) {
      notice("error", capabilityError(error, t));
    } finally {
      setChecking(false);
    }
  }
  async function local() {
    try {
      const path = await cap.services.chooseDirectory(
        t("settings.pluginSettings.chooseFolder"),
      );
      if (path) setTrust({ type: "local", path });
    } catch (error) {
      notice("error", capabilityError(error, t));
    }
  }
  function submit() {
    const address = form.url.trim();
    form.setError("");
    if (!form.type || !address) {
      form.setError(t("settings.pluginSettings.addressRequired"));
      return;
    }
    if (form.type === "url" && !isHttpsUrl(address)) {
      form.setError(t("settings.pluginSettings.httpsRequired"));
      return;
    }
    setTrust(remoteSource(form.type, address, form.ref.trim()));
  }
  function closeConflict() {
    if (busy) return;
    setPending(null);
    setTarget("");
  }
  async function resolve(action: "installCopy" | "updateExisting") {
    if (!pending) return;
    setResolving(action);
    try {
      const result = await cap.installPack(pending.source, {
        conflictAction: action,
        ...(action === "updateExisting" && target ? { target } : {}),
      });
      if (!result) return;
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
      notice("error", capabilityError(error, t));
    } finally {
      setResolving(null);
    }
  }
  const git = form.type === "git";
  return (
    <>
      <AddMenu
        busy={busy}
        items={[
          {
            icon: IconFolderPlus,
            text: t("settings.pluginSettings.installLocal"),
            onSelect: () => void local(),
          },
          {
            icon: IconGitBranch,
            text: t("settings.pluginSettings.installGit"),
            onSelect: () => form.open("git"),
          },
          {
            icon: IconLink,
            text: t("settings.pluginSettings.installUrl"),
            onSelect: () => form.open("url"),
          },
        ]}
      />
      <RemoteSourceDialog
        form={form}
        busy={busy}
        title={t(
          git
            ? "settings.pluginSettings.installGit"
            : "settings.pluginSettings.installUrl",
        )}
        description={t(
          git
            ? "settings.pluginSettings.gitDescription"
            : "settings.pluginSettings.urlDescription",
        )}
        urlLabel={t(
          git
            ? "settings.pluginSettings.repositoryAddress"
            : "settings.pluginSettings.archiveUrl",
        )}
        urlPlaceholder={
          git
            ? "https://github.com/example/plugin.git"
            : "https://example.com/plugin.zip"
        }
        refLabel={
          <>
            {t("settings.pluginSettings.gitRef")}{" "}
            <span className="font-normal text-muted-foreground">
              {t("settings.pluginSettings.optional")}
            </span>
          </>
        }
        refPlaceholder={t("settings.pluginSettings.gitRefPlaceholder")}
        submitLabel={t(
          busy
            ? checking
              ? "settings.pluginSettings.checking"
              : "settings.pluginSettings.installing"
            : "settings.pluginSettings.install",
        )}
        onSubmit={submit}
      />
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) closeConflict();
        }}
      >
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>
              {t("settings.pluginSettings.conflictTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("settings.pluginSettings.conflictDescription")}
            </DialogDescription>
          </DialogHeader>
          <RadioGroup
            aria-label={t("settings.pluginSettings.conflictTitle")}
            value={target}
            onValueChange={setTarget}
          >
            {(pending?.conflict.candidates ?? []).map((candidate) => (
              <RadioGroupItem key={candidate.id} value={candidate.id}>
                <div className="truncate font-medium">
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
              </RadioGroupItem>
            ))}
          </RadioGroup>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="ghost" disabled={busy} onClick={closeConflict}>
              {t("settings.pluginSettings.skipInstall")}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void resolve("installCopy")}
            >
              {resolving === "installCopy" && <Spinner />}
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
              {resolving === "updateExisting" && <Spinner />}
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
    form = useRemoteSource();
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
      if (path) await install({ type: "local", path });
    } catch (error) {
      notice("error", failure(error));
    }
  }
  async function submit() {
    const address = form.url.trim();
    if (!form.type || !address) {
      form.setError(t("capabilityCenter.skills.sourceRequired"));
      return;
    }
    try {
      if (await install(remoteSource(form.type, address, form.ref.trim())))
        form.dismiss();
    } catch (error) {
      notice("error", failure(error));
    }
  }
  return (
    <>
      <AddMenu
        busy={busy}
        label={t("capabilityCenter.skills.installMenu")}
        items={[
          {
            icon: IconFolderPlus,
            text: t("capabilityCenter.skills.installLocal"),
            onSelect: () => void local(),
          },
          {
            icon: IconGitBranch,
            text: t("capabilityCenter.skills.installGit"),
            onSelect: () => form.open("git"),
          },
          {
            icon: IconLink,
            text: t("capabilityCenter.skills.installUrl"),
            onSelect: () => form.open("url"),
          },
        ]}
      />
      <RemoteSourceDialog
        form={form}
        busy={busy}
        title={t(
          form.type === "git"
            ? "capabilityCenter.skills.installGit"
            : "capabilityCenter.skills.installUrl",
        )}
        description={t("capabilityCenter.skills.remoteDescription")}
        urlLabel={t("capabilityCenter.skills.sourceUrl")}
        urlPlaceholder={t("capabilityCenter.skills.sourceUrlPlaceholder")}
        refLabel={t("capabilityCenter.skills.gitRef")}
        refPlaceholder={t("capabilityCenter.skills.gitRefPlaceholder")}
        submitLabel={t(
          busy
            ? "capabilityCenter.skills.installing"
            : "capabilityCenter.skills.install",
        )}
        onSubmit={() => void submit()}
      />
    </>
  );
}
