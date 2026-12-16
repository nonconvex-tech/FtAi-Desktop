import { LoginSubjects } from "../auth/LoginSubjects";
import { useEffect, useState } from "react";
import { useStore } from "zustand";
import {
  IconArrowsLeftRight,
  IconChevronRight,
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
import { cn } from "@/lib/utils";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { Button } from "../ui/Button";
import { Spinner } from "../ui/Spinner";
import { ShortcutHint } from "../common/ShortcutHint";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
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

// 触发按钮与菜单账号卡片共用头像：侧栏底栏 24px、菜单卡片 36px。
const AVATAR_SIZE = {
  trigger: { box: "size-6", text: "text-xs" },
  card: { box: "size-9", text: "text-sm" },
} satisfies Record<string, { box: string; text: string }>;

/** 已登录显示头像图（加载失败回退首字母），未登录显示登录图标；头像地址换了就重新尝试加载。 */
function AccountAvatar({
  avatar,
  initial,
  size,
}: {
  avatar?: string | null;
  /** 已登录时的首字母；未登录传 undefined。 */
  initial?: string;
  size: keyof typeof AVATAR_SIZE;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const { box, text } = AVATAR_SIZE[size];
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/10 text-primary",
        box,
      )}
    >
      {avatar && failedSrc !== avatar ? (
        <img
          src={avatar}
          alt=""
          className="size-full object-cover"
          onError={() => setFailedSrc(avatar)}
        />
      ) : initial ? (
        <span className={cn("font-medium", text)}>{initial}</span>
      ) : (
        <IconLogin2 className="size-3.5" />
      )}
    </span>
  );
}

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
  const [menuOpen, setMenuOpen] = useState(false);
  const user = account?.user,
    name = user?.name || user?.email || t("sidebar.account.userFallback");
  const active = buildLoginSubjects(user ?? null).find(
      (subject) => subject.active,
    ),
    activeSubscription = subjectSubscription(active, state.plans),
    plan = resolveSubjectPlanLabel(activeSubscription, t),
    planVariant = resolveSubjectPlanVariant(activeSubscription);
  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="app-shell-account-trigger focus-ring window-no-drag flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-base leading-5 text-sidebar-foreground hover:bg-accent active:bg-sidebar-row-fill-strong data-[state=open]:bg-sidebar-row-fill"
          aria-label={t("sidebar.accountMenu", { name })}
        >
          <AccountAvatar
            avatar={user?.avatar}
            initial={user ? name[0]?.toUpperCase() : undefined}
            size="trigger"
          />
          <span className="min-w-0 flex-1 truncate">
            {user ? name : t("sidebar.account.signIn")}
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={8}
        className="w-64"
      >
          <DropdownMenuItem
            className="group/account-item min-w-0 gap-3 py-2.5"
            onSelect={() => {
              if (user) shell.openSettings("account");
              else void personal.startLogin();
            }}
          >
            <AccountAvatar
              avatar={user?.avatar}
              initial={user ? name[0]?.toUpperCase() : undefined}
              size="card"
            />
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
            <IconChevronRight className="group-hover/account-item:translate-x-0.5" />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {canSwitchLoginSubject(user ?? null) && (
            <DropdownMenuItem
                onSelect={() => personal.openSwitch()}
            >
              <IconArrowsLeftRight />
              {t("switchSubject.menu")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onSelect={() => shell.openSettings()}
          >
            <IconSettings />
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
                        onSelect={() => {
                    app.foundation.keybindings.run(command.key);
                  }}
                >
                  <Icon />
                  {command.label()}
                </DropdownMenuItem>
              );
            })}
          {user && (
            <DropdownMenuItem
                disabled={state.busy}
              onSelect={() => {
                void personal.logout();
              }}
            >
              <IconLogout />
              {t("sidebar.account.signOut")}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuLabel>
            {t("common.appVersion", { version: __APP_VERSION__ })}
          </DropdownMenuLabel>
        </DropdownMenuContent>
      </DropdownMenu>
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
        <DialogContent>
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
              variant="ghost"
              disabled={state.busy}
              onClick={() => personal.closeSwitch()}
            >
              {t("common.cancel")}
            </Button>
            <Button
              disabled={!subject || subject.active || state.busy}
              onClick={() => {
                if (subject)
                  void personal.switchSubject(subjectCompanyId(subject));
              }}
            >
              {state.busy && <Spinner />}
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
          size="sm"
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
