import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useStore } from "zustand";
import { IconExternalLink } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useInternalSsoAvailable } from "@/lib/internal-sso-registry";
import { cn } from "@/lib/utils";
import { useManagedModelExtension } from "@/lib/managed-provider-registry";
import { subscriptionAvailable, useSubscriptionProviders } from "@/lib/subscription-providers";
import {
  buildLoginSubjects,
  defaultLoginSubject,
  resolveSubjectPlanLabel,
  resolveSubjectPlanVariant,
  subjectCompanyId,
  subjectSubscription,
} from "@/lib/login-subject";
import type { User } from "@/types";
import { LoginSubjects } from "./LoginSubjects";
import { CredentialStoreDialog, CredentialStoreNotice } from "../CredentialStoreNotice";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";
import { WindowPage } from "../layout/WindowTitlebar";
import mark from "@/assets/ftai-mark.svg";
import logo from "@/assets/ftai-logo.svg";
import logoDark from "@/assets/ftai-logo-dark.svg";

/** 根级接管登录展示，业务实例和持久资源仍由原应用拥有；隐藏工作区同时退出焦点序列。 */
export function AccountGate({ children }: { children: ReactNode }) {
  const app = useApplication();
  return app.accountFlow ? <Gate>{children}</Gate> : children;
}
function Gate({ children }: { children: ReactNode }) {
  const app = useApplication(),
    flow = app.accountFlow!,
    state = useStore(flow.store),
    phase = useStore(app.store, (state) => state.phase);
  const main =
    state.view === "app" || phase === "failed" || phase === "disposed";
  return (
    <>
      <div
        className={main ? "flex h-screen min-h-0 flex-col" : "hidden"}
        {...(!main ? { inert: "", "aria-hidden": true } : {})}
      >
        {children}
      </div>
      {!main && <AccountView />}
      <CredentialStoreDialog />
    </>
  );
}
/**
 * 登录流程的一页。右上角的「更新与反馈」打开主进程自己的那一页：登录不了时也能检查更新、提交反馈、导出诊断日志。
 * `slow` 用于平时一闪而过的页，等得久了（同生命线页的启动时限）才出现，免得每次启动都闪一下。
 */
function AccountPage({ slow = false, ...props }: ComponentProps<typeof WindowPage> & { slow?: boolean }) {
  const { lifeline } = useApplication(),
    { t } = useCoreMessages();
  return (
    <WindowPage
      {...props}
      action={
        lifeline && (
          <Button
            variant="ghost"
            size="xs"
            className={cn("text-muted-foreground", slow && "animate-in fade-in fill-mode-backwards delay-[8s]")}
            onClick={lifeline.checkForUpdates}
          >
            {t("onboarding.support")}
          </Button>
        )
      }
    />
  );
}
function AccountView() {
  const app = useApplication(),
    flow = app.accountFlow!,
    state = useStore(flow.store),
    hasCustomProviders = useStore(
      app.identity,
      (identity) => identity.customProviders.length > 0,
    ),
    subscriptions = useSubscriptionProviders(),
    hasOwnModels = hasCustomProviders || subscriptions.some(subscriptionAvailable),
    { t } = useCoreMessages();
  const skipLabel = subscriptions.length
    ? hasOwnModels ? "onboarding.continueWithOwnModels" : "onboarding.configureOwnModels"
    : hasCustomProviders ? "onboarding.continueWithCustomModels" : "onboarding.continueWithoutSignIn";
  if (state.view === "loading")
    // 启动判断登录态时只有圆环，不带文案。
    return (
      <AccountPage data-account-view="loading" slow>
        <div className="flex flex-1 items-center justify-center">
          <Spinner size="md" label={t("shell.starting")} />
        </div>
      </AccountPage>
    );
  if (state.view === "signing-in")
    return (
      <AccountPage data-account-view="signing-in">
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
          <Spinner size="md" />
          <p className="text-sm text-muted-foreground">
            {t("onboarding.signingIn")}
          </p>
        </div>
      </AccountPage>
    );
  if (state.view === "onboarding")
    return (
      <AccountPage data-account-view="onboarding">
        <div className="flex flex-1 flex-col items-center justify-center gap-14 px-12 pt-14">
          <img src={mark} alt="" className="size-20" />
          <div className="flex flex-col items-center gap-2 text-center">
            <h1 className="text-2xl font-semibold tracking-tight">
              {t("onboarding.title")}
            </h1>
            <p className="text-sm text-muted-foreground">
              {t("onboarding.tagline")}
            </p>
          </div>
        </div>
        <div className="flex flex-col gap-3 px-12 pb-12">
          <CredentialStoreNotice place="page" />
          {state.errorKey && (
            <Notice
              tone="danger"
              title={t(state.errorKey)}
              className="select-text"
            />
          )}
          <Button
            size="xl"
            className="w-full"
            onClick={() => {
              void flow.startLogin();
            }}
          >
            {t("onboarding.getStarted")}
          </Button>
          {(state.allowSkipLogin || hasOwnModels) && (
            <Button
              variant="ghost"
              size="lg"
              className="w-full"
              onClick={() => {
                flow.skipLogin();
              }}
            >
              {t(skipLabel)}
            </Button>
          )}
        </div>
      </AccountPage>
    );
  if (state.view === "login") {
    // 打开中与等待浏览器完成登录都算进行中：主按钮禁用并转圈。
    const pending = state.opening || state.waiting;
    return (
      <AccountPage
        data-account-view="login"
        back={() => {
          void flow.cancel();
        }}
      >
        <div className="flex min-h-0 flex-1 flex-col px-12 pb-12">
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-center">
            <h1 className="text-lg font-semibold">
              {t("onboarding.browserTitle")}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {t(
                state.waiting
                  ? "onboarding.browserWaitingHint"
                  : "onboarding.browserDescription",
              )}
            </p>
          </div>
          <div className="flex shrink-0 flex-col gap-2">
            <Button
              size="xl"
              className="w-full"
              disabled={pending}
              onClick={() => {
                void flow.startLogin();
              }}
            >
              {pending ? <Spinner /> : <IconExternalLink />}
              {t(
                state.opening
                  ? "onboarding.browserOpening"
                  : state.waiting
                    ? "onboarding.browserWaiting"
                    : "onboarding.browserAction",
              )}
            </Button>
            {/* 只有浏览器已打开、等待回跳时才能放弃本次尝试；打开途中走返回。 */}
            {state.waiting && (
              <Button
                variant="ghost"
                size="lg"
                onClick={() => {
                  void flow.cancel(false);
                }}
              >
                {t("common.cancel")}
              </Button>
            )}
          </div>
        </div>
      </AccountPage>
    );
  }
  if (state.view === "select-subject") return <SelectSubject />;
  return <ExtensionAuthorization />;
}
function defaultSubjectId(user: User | null) {
  return defaultLoginSubject(buildLoginSubjects(user))?.id ?? null;
}
/** 选择登录主体屏只在该视图挂载：默认主体在首帧就选中，确认按钮不闪禁用。 */
function SelectSubject() {
  const app = useApplication(),
    user = useStore(app.identity, (state) => state.account)?.user ?? null;
  // 本屏内换了账号就整块重建，按新账号重选默认主体。
  return <SubjectPicker key={user?.id ?? ""} user={user} />;
}
function SubjectPicker({ user }: { user: User | null }) {
  const app = useApplication(),
    flow = app.accountFlow!,
    switching = useStore(flow.store, (state) => state.switching),
    dark = useStore(app.foundation.preferences.store, (state) => state.dark),
    personal = app.personalSettings!,
    plans = useStore(personal.store, (state) => state.plans),
    { t } = useCoreMessages();
  const [selected, setSelected] = useState(() => defaultSubjectId(user));
  const subjects = buildLoginSubjects(user).map((subject) => {
    const subscription = subjectSubscription(subject, plans);
    return {
      ...subject,
      planLabel: resolveSubjectPlanLabel(subscription, t),
      planVariant: resolveSubjectPlanVariant(subscription),
    };
  });
  // 套餐徽标随登录态拉取，失败不影响选择。
  useEffect(() => {
    void personal.loadPlans();
  }, [personal]);
  const subject = subjects.find((subject) => subject.id === selected);
  return (
    <AccountPage data-account-view="select-subject">
      <div className="flex min-h-0 flex-1 flex-col px-6 pb-10">
        <div className="flex min-h-0 flex-1 flex-col justify-center gap-3 pb-8">
          <img
            src={dark ? logoDark : logo}
            alt={t("onboarding.title")}
            className="mb-1 h-7 w-auto shrink-0 self-start"
          />
          <h1 className="shrink-0 text-sm font-semibold">
            {t("selectSubject.title")}
          </h1>
          <LoginSubjects
            subjects={subjects}
            selected={selected}
            onSelect={setSelected}
            busy={switching}
            activeLabel="selectSubject.lastUsed"
          />
        </div>
        <Button
          size="xl"
          className="w-full shrink-0"
          disabled={!subject || switching}
          onClick={async () => {
            if (!subject) return;
            await flow.confirmSubject(subjectCompanyId(subject));
            // 切换失败留在本屏，由页面顶部提示告知，不在列表下插红字。
            // 流程把失败记成 errorKey，成功则离开本屏，所以返回后仍在本屏且带 errorKey 即本次失败。
            const after = flow.store.getState();
            if (after.view === "select-subject" && after.errorKey)
              app.foundation.notices.showNotice("error", t(after.errorKey));
          }}
        >
          {switching && <Spinner />}
          {t(switching ? "selectSubject.entering" : "selectSubject.confirm")}
        </Button>
      </div>
    </AccountPage>
  );
}
/** 登录后补充授权门禁：由已注册的托管模型扩展接管页面内容，主应用只提供窗口外壳与企业 SSO 桥接。 */
function ExtensionAuthorization() {
  const app = useApplication(),
    flow = app.accountFlow!,
    personal = app.personalSettings!,
    sso = useStore(personal.store),
    registrySsoAvailable = useInternalSsoAvailable(),
    ssoAvailable = registrySsoAvailable || personal.hasSso(),
    ext = useManagedModelExtension();
  const PostAuthGate = ext?.PostAuthGate;
  if (!PostAuthGate) return null;
  return (
    <AccountPage data-account-view="authorize-extension">
      <PostAuthGate
        onContinue={() => flow.continue()}
        onSignOut={() => {
          void personal.logout();
        }}
        sso={{
          available: ssoAvailable,
          connected: !!sso.sso?.connected,
          busy: sso.ssoState !== "idle",
          load: () => {
            void personal.loadAccount();
          },
          connect: async () => {
            if (!personal.store.getState().sso?.connected) {
              await personal.ssoAction("connect", { notify: false });
            }
          },
          cancel: async () => {
            if (personal.store.getState().ssoState === "connecting") {
              await personal.cancelSso();
            }
          },
        }}
      />
    </AccountPage>
  );
}
