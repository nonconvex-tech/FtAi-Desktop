import { useEffect, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  IconAlertCircle,
  IconExternalLink,
  IconLoader2,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useInternalSsoAvailable } from "@/lib/internal-sso-registry";
import { useManagedModelExtension } from "@/lib/managed-provider-registry";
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
import { Button } from "@ftai/design-system";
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
    </>
  );
}
/** 登录流程的圆环转圈，启动与登录中两屏共用。 */
const SPINNER =
  "size-8 animate-spin rounded-full border-2 border-primary border-t-transparent";
function AccountView() {
  const app = useApplication(),
    flow = app.accountFlow!,
    state = useStore(flow.store),
    hasCustomProviders = useStore(
      app.identity,
      (identity) => identity.customProviders.length > 0,
    ),
    { t } = useCoreMessages();
  if (state.view === "loading")
    // 启动判断登录态时只有圆环，不带文案。
    return (
      <WindowPage data-account-view="loading">
        <div className="flex flex-1 items-center justify-center">
          <div
            role="status"
            aria-label={t("shell.starting")}
            className={SPINNER}
          />
        </div>
      </WindowPage>
    );
  if (state.view === "signing-in")
    return (
      <WindowPage data-account-view="signing-in">
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
          <div aria-hidden className={SPINNER} />
          <p className="text-sm text-muted-foreground">
            {t("onboarding.signingIn")}
          </p>
        </div>
      </WindowPage>
    );
  if (state.view === "onboarding")
    return (
      <WindowPage data-account-view="onboarding">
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
          {state.errorKey && (
            <p
              role="alert"
              className="window-no-drag flex select-text items-start gap-1.5 text-xs text-destructive"
            >
              <IconAlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{t(state.errorKey)}</span>
            </p>
          )}
          <Button
            variant="primary"
            size="xl"
            className="window-no-drag w-full"
            onClick={() => {
              void flow.startLogin();
            }}
          >
            {t("onboarding.getStarted")}
          </Button>
          {(state.allowSkipLogin || hasCustomProviders) && (
            <Button
              variant="ghost"
              size="lg"
              className="window-no-drag w-full text-muted-foreground"
              onClick={() => {
                flow.skipLogin();
              }}
            >
              {t(
                hasCustomProviders
                  ? "onboarding.continueWithCustomModels"
                  : "onboarding.continueWithoutSignIn",
              )}
            </Button>
          )}
        </div>
      </WindowPage>
    );
  if (state.view === "login") {
    // 打开中与等待浏览器完成登录都算进行中：主按钮禁用并转圈。
    const pending = state.opening || state.waiting;
    return (
      <WindowPage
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
              variant="primary"
              size="xl"
              className="window-no-drag w-full"
              disabled={pending}
              onClick={() => {
                void flow.startLogin();
              }}
            >
              {pending ? (
                <IconLoader2 className="animate-spin" />
              ) : (
                <IconExternalLink className="size-4" />
              )}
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
                className="window-no-drag"
                onClick={() => {
                  void flow.cancel(false);
                }}
              >
                {t("common.cancel")}
              </Button>
            )}
          </div>
        </div>
      </WindowPage>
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
    flow = app.accountFlow!,
    switching = useStore(flow.store, (state) => state.switching),
    account = useStore(app.identity, (state) => state.account),
    dark = useStore(app.foundation.preferences.store, (state) => state.dark),
    personal = app.personalSettings!,
    plans = useStore(personal.store, (state) => state.plans),
    { t } = useCoreMessages();
  const user = account?.user ?? null;
  const [selected, setSelected] = useState(() => defaultSubjectId(user));
  const subjects = buildLoginSubjects(user).map((subject) => {
    const subscription = subjectSubscription(subject, plans);
    return {
      ...subject,
      planLabel: resolveSubjectPlanLabel(subscription, t),
      planVariant: resolveSubjectPlanVariant(subscription),
    };
  });
  // 套餐徽标随登录态拉取，失败不影响选择；本屏内换了账号就按新账号重选默认主体。
  useEffect(() => {
    setSelected(defaultSubjectId(user));
    void personal.loadPlans();
  }, [personal, user?.id]);
  const subject = subjects.find((subject) => subject.id === selected);
  return (
    <WindowPage data-account-view="select-subject">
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
            className="window-no-drag-clip"
            subjects={subjects}
            selected={selected}
            onSelect={setSelected}
            busy={switching}
            activeLabel="selectSubject.lastUsed"
          />
        </div>
        <Button
          variant="primary"
          size="xl"
          className="window-no-drag w-full shrink-0"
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
          {switching && <IconLoader2 className="animate-spin" />}
          {t(switching ? "selectSubject.entering" : "selectSubject.confirm")}
        </Button>
      </div>
    </WindowPage>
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
    <WindowPage data-account-view="authorize-extension">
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
    </WindowPage>
  );
}
