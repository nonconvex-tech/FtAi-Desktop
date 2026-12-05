import { Tooltip, TooltipTrigger, TooltipContent } from "../ui/Tooltip";
import { LoginSubjects } from "../auth/LoginSubjects";
import { useEffect, useState } from "react";
import { useStore } from "zustand";
import {
  IconArrowsLeftRight,
  IconChevronRight,
  IconLoader2,
  IconLogin2,
  IconLogout,
  IconSettings,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import {
  buildLoginSubjects,
  canSwitchLoginSubject,
  defaultLoginSubject,
  resolveSubjectPlanLabel,
  resolveSubjectPlanVariant,
  subjectCompanyId,
  subjectSubscription,
} from "@/lib/login-subject";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { Button, IconButton } from "@ftai/design-system";
import { ShortcutHint } from "../common/ShortcutHint";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "../ui/DropdownMenu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/Dialog";
import { InternalUserMark } from "./AccountSettings";

export function AccountMenu() {
  const app = useApplication(),
    shell = useShell(),
    personal = app.personalSettings!,
    state = useStore(personal.store),
    account = useStore(app.identity, (state) => state.account),
    { t } = useCoreMessages();
  const commands = useStore(
    shell.features.registry.store,
    (state) => state.commands,
  );
  const [menuOpen, setMenuOpen] = useState(false),
    [tooltipOpen, setTooltipOpen] = useState(false);
  const [failedAvatar, setFailedAvatar] = useState(false);
  useEffect(() => setFailedAvatar(false), [account?.user?.avatar]);
  const user = account?.user,
    name = user?.name || user?.email || t("sidebar.account.userFallback");
  // 触发按钮与菜单账号卡片共用头像内容，尺寸分两档：按钮 28px、卡片 36px。
  const avatar = (size: "trigger" | "card") => (
    <span
      className={`flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/10 text-link ${size === "card" ? "size-9" : "size-7"}`}
    >
      {user?.avatar && !failedAvatar ? (
        <img
          src={user.avatar}
          alt=""
          className="size-full object-cover"
          onError={() => setFailedAvatar(true)}
        />
      ) : user ? (
        <span
          className={`${size === "card" ? "text-sm" : "text-xs"} font-medium`}
        >
          {name[0]?.toUpperCase()}
        </span>
      ) : (
        <IconLogin2 className="size-4" />
      )}
    </span>
  );
  const active = buildLoginSubjects(user ?? null).find(
      (subject) => subject.active,
    ),
    activeSubscription = subjectSubscription(active, state.plans),
    plan = resolveSubjectPlanLabel(activeSubscription, t),
    planVariant = resolveSubjectPlanVariant(activeSubscription);
  return (
    <Tooltip open={tooltipOpen && !menuOpen} onOpenChange={setTooltipOpen}>
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          setTooltipOpen(false);
        }}
      >
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <IconButton
              variant="ghost"
              size="xl"
              className="app-shell-rail-button window-no-drag"
              label={t("sidebar.accountMenu", { name })}
              icon={avatar("trigger")}
            />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <DropdownMenuContent
          align="end"
          side="right"
          sideOffset={8}
          className="w-64 rounded-surface p-1"
          onCloseAutoFocus={() => {
            // 保留菜单默认的焦点恢复；恢复完成后关闭旧悬停提示，避免被程序还焦点立即重开。
            queueMicrotask(() => setTooltipOpen(false));
          }}
        >
          <DropdownMenuItem
            className="group/account-item flex min-w-0 cursor-pointer items-center gap-3 rounded-md px-2 py-2.5"
            onSelect={() => {
              if (user) shell.openSettings("account");
              else void personal.startLogin();
            }}
          >
            {avatar("card")}
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-popover-foreground">
                <span className="truncate">
                  {user ? name : t("sidebar.account.signIn")}
                </span>
                {account?.internal && <InternalUserMark />}
              </div>
              {plan && (
                <span className={`plan-badge plan-badge-${planVariant}`}>
                  {plan}
                </span>
              )}
              <div className="truncate text-xs text-muted-foreground">
                {user?.email ||
                  t(
                    user
                      ? "sidebar.account.signedIn"
                      : "sidebar.account.syncAfterSignIn",
                  )}
              </div>
            </div>
            <IconChevronRight className="size-4 shrink-0 text-muted-foreground group-hover/account-item:translate-x-0.5" />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {canSwitchLoginSubject(user ?? null) && (
            <DropdownMenuItem
              className="cursor-pointer"
              onSelect={() => personal.openSwitch()}
            >
              <IconArrowsLeftRight className="size-4" />
              {t("switchSubject.menu")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            className="cursor-pointer"
            onSelect={() => shell.openSettings()}
          >
            <IconSettings className="size-4" />
            {t("sidebar.account.settings")}
            <ShortcutHint actionId="toggleSettings" className="ml-auto" />
          </DropdownMenuItem>
          {commands
            .filter(
              (command) =>
                command.accountMenu && (command.available?.() ?? true),
            )
            .map((command) => {
              const Icon = command.accountMenu!.icon;
              return (
                <DropdownMenuItem
                  key={command.key}
                  className="cursor-pointer"
                  onSelect={() => {
                    app.foundation.keybindings.run(command.key);
                  }}
                >
                  <Icon className="size-4" />
                  {command.label()}
                </DropdownMenuItem>
              );
            })}
          {user && (
            <DropdownMenuItem
              className="cursor-pointer"
              disabled={state.busy}
              onSelect={() => {
                void personal.logout();
              }}
            >
              <IconLogout className="size-4" />
              {t("sidebar.account.signOut")}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <div className="px-2 py-1 text-xs tabular-nums text-muted-foreground">
            {t("common.appVersion", { version: __APP_VERSION__ })}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      <TooltipContent side="right">{name}</TooltipContent>
    </Tooltip>
  );
}

export function AccountDialogs() {
  const app = useApplication(),
    personal = app.personalSettings!,
    state = useStore(personal.store),
    account = useStore(app.identity, (state) => state.account),
    { t } = useCoreMessages();
  const [selected, setSelected] = useState<string | null>(null);
  const subjects = buildLoginSubjects(account?.user ?? null).map((subject) => {
    const subscription = subjectSubscription(subject, state.plans);
    return {
      ...subject,
      planLabel: resolveSubjectPlanLabel(subscription, t),
      planVariant: resolveSubjectPlanVariant(subscription),
    };
  });
  useEffect(() => {
    if (state.switchOpen)
      setSelected(
        defaultLoginSubject(buildLoginSubjects(account?.user ?? null))?.id ??
          null,
      );
  }, [state.switchOpen, account?.user?.id, account?.user?.activeCompanyId]);
  const subject = subjects.find((subject) => subject.id === selected);
  return (
    <>
      <Dialog
        open={state.switchOpen}
        onOpenChange={(open) => {
          if (!open) personal.closeSwitch();
        }}
      >
        {/* 切换中保留关闭按钮；关闭请求由 closeSwitch 在切换期间忽略。 */}
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("switchSubject.title")}</DialogTitle>
            <DialogDescription>
              {t("switchSubject.description")}
            </DialogDescription>
          </DialogHeader>
          <LoginSubjects
            subjects={subjects}
            selected={selected}
            onSelect={setSelected}
            busy={state.busy}
            activeLabel="switchSubject.current"
            className="max-h-72"
          />
          <DialogFooter>
            <Button
              size="xl"
              variant="ghost"
              disabled={state.busy}
              onClick={() => personal.closeSwitch()}
            >
              {t("common.cancel")}
            </Button>
            <Button
              size="xl" variant="primary" disabled={!subject || subject.active || state.busy}
              onClick={() => {
                if (subject)
                  void personal.switchSubject(subjectCompanyId(subject));
              }}
            >
              {state.busy && <IconLoader2 className="animate-spin" />}
              {t(
                state.busy
                  ? "switchSubject.switching"
                  : "switchSubject.confirm",
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={state.aboutOpen}
        onOpenChange={(open) => {
          if (!open) personal.closeAbout();
        }}
      >
        <DialogContent
          className="max-w-sm"
          {...(state.version ? {} : { "aria-describedby": undefined })}
        >
          <DialogHeader>
            <DialogTitle className="text-xl">
              {t("aboutDialog.title", { app: APP_DISPLAY_NAME })}
            </DialogTitle>
            {/* 版本号未取到时不渲染描述行：标题已带应用名，不再重复一行。 */}
            {state.version && (
              <DialogDescription>
                {t("aboutDialog.version", { version: state.version })}
              </DialogDescription>
            )}
          </DialogHeader>
        </DialogContent>
      </Dialog>
    </>
  );
}
