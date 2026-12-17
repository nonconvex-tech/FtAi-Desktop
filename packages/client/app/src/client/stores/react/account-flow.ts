import { isInternalUser } from "@/lib/internal-user";
import { getSubscriptionProviders, subscribeSubscriptionProviders, subscriptionAvailable } from "@/lib/subscription-providers";
import {
  getManagedModelExtension,
  subscribeManagedModelExtension,
} from "@/lib/managed-provider-registry";
import type { User } from "@/types";
import { createStore } from "zustand/vanilla";
import { AccountRemoteError, type AccountSnapshot, type AuthService } from "@/services/auth.service";
import type { windowChromeService } from "@/services/window-chrome.service";
import { logger } from "@/lib/logger";

export type AccountView =
  | "loading"
  | "onboarding"
  | "login"
  | "signing-in"
  | "select-subject"
  | "authorize-extension"
  | "app";
export interface AccountFlowServices {
  auth: AuthService;
  window?: Pick<
    typeof windowChromeService,
    "getSize" | "setSize" | "setMinimumSize" | "show"
  >;
  openExternal(url: string): Promise<unknown>;
}
/** 窗口尺寸：登录页小窗，主界面最小值照 Codex；主窗口小于 MAIN_SMALL 时放大到默认值。 */
const LOGIN_MIN = { width: 400, height: 500 };
const LOGIN_SIZE = { width: 400, height: 600 };
const MAIN_MIN = { width: 480, height: 600 };
const MAIN_SMALL = 600;
const MAIN_DEFAULT = { width: 1280, height: 800 };
/** 登录进度属于窗口；只跟随本窗口发起的尝试，组件卸载不能中断已进入验证的回跳。 */
export function createAccountFlow(
  services: AccountFlowServices,
  account: () => AccountSnapshot | null,
  hasCustomProviders: () => boolean,
  dark: () => boolean,
) {
  const store = createStore(() => ({
    view: "loading" as AccountView,
    errorKey: "",
    opening: false,
    waiting: false,
    switching: false,
    /** 是否允许免登录跳过欢迎页（由构建默认策略与运行时 FTAI_ALLOW_SKIP_LOGIN 决定）。 */
    allowSkipLogin: false,
    /** 本次以访客身份进入（用户跳过或恢复可用订阅）；处理接入问题时不因空账号快照返回欢迎页。 */
    skipped: false,
    /** 每次以零自定义模型状态跳过登录时递增，供外壳一次性打开「设置 → 模型」。 */
    skipLandingToken: 0,
  }));
  let lastSignedIn = false;
  // 插件可能晚于首份账号快照挂载。只在冷启动时允许它自动放行，不能打断用户发起的登录或撤销显式退出。
  let checkingSubscription = true;
  const hasOwnModels = () => hasCustomProviders() || getSubscriptionProviders().some(subscriptionAvailable);
  function checkInitialAccess() {
    if (!checkingSubscription || disposed || !initialized) return;
    const subscriptions = getSubscriptionProviders();
    if (account()?.user || hasOwnModels()) {
      checkingSubscription = false;
      // 额度受限、切号或退出订阅后仍要能在当前窗口处理错误和重新授权，不能被空账号快照踢回登录页。
      if (!account()?.user && subscriptions.some(subscriptionAvailable)) store.setState({ skipped: true });
      enter();
    } else if (store.getState().view === "loading" && subscriptions.every(item => item.isReady())) {
      view("onboarding");
    }
  }
  let disposed = false,
    initialized = false,
    attempt: string | null = null,
    /** 正在拉起浏览器的那一次启动；同时表示「启动中」，被取消或结束后为空。 */
    launch: object | null = null,
    returnToApp = false,
    revision = 0,
    windowWrites = Promise.resolve();
  /** 清空登录尝试的全部状态。 */
  function resetAttempt() {
    launch = null;
    attempt = null;
    returnToApp = false;
  }
  function view(next: AccountView) {
    if (disposed) return;
    store.setState({ view: next });
    const request = ++revision;
    windowWrites = windowWrites
      .then(async () => {
        if (disposed || request !== revision || !services.window) return;
        const main = next === "app";
        await services.window.setMinimumSize(main ? MAIN_MIN : LOGIN_MIN);
        if (disposed || request !== revision) return;
        if (!main) await services.window.setSize(LOGIN_SIZE);
        else {
          const size = await services.window.getSize();
          if (
            !disposed &&
            request === revision &&
            (size.width < MAIN_SMALL || size.height < MAIN_SMALL)
          )
            await services.window.setSize(MAIN_DEFAULT);
        }
      })
      .catch((error) =>
        logger.warn("[react:account-flow] window transition failed", error),
      );
  }
  function accountContext(user?: User) {
    const snapshot = account();
    const signedIn = !!(user ?? snapshot?.user);
    const internal = user ? isInternalUser(user) : !!snapshot?.internal;
    return { signedIn, internal };
  }
  function needsPostAuthGate(user?: User): boolean {
    const ext = getManagedModelExtension();
    if (!ext?.PostAuthGate) return false;
    return ext.isApplicable(accountContext(user)) && ext.isReady() && !ext.isAuthorized();
  }
  function enter(user?: User) {
    view(needsPostAuthGate(user) ? "authorize-extension" : "app");
  }
  function changed() {
    if (disposed || !initialized) return;
    const snapshot = account(),
      signIn = snapshot?.signIn;
    const signedIn = !!snapshot?.user,
      becameSignedIn = signedIn && !lastSignedIn;
    lastSignedIn = signedIn;
    if (attempt && signIn?.id === attempt) {
      if (signIn.phase === "verifying") {
        view("signing-in");
        void services.window
          ?.show()
          .catch((error) =>
            logger.warn(
              "[react:account-flow] showing login callback failed",
              error,
            ),
          );
      } else if (signIn.phase === "succeeded") {
        attempt = null;
        returnToApp = false;
        store.setState({ opening: false, waiting: false, skipped: false });
        if (snapshot?.user?.availableCompanies?.length) view("select-subject");
        else enter();
      } else if (["failed", "keyring-failed", "unreachable", "expired"].includes(signIn.phase)) {
        attempt = null;
        returnToApp = false;
        store.setState({
          opening: false,
          waiting: false,
          errorKey:
            signIn.phase === "keyring-failed"
              ? "onboarding.signInKeyringFailed"
              : signIn.phase === "unreachable"
                ? "onboarding.signInTimedOut"
                : "onboarding.signInFailed",
        });
        view("onboarding");
      } else if (signIn.phase === "cancelled") {
        attempt = null;
        store.setState({ opening: false, waiting: false });
      }
      return;
    }
    // 导入器晚到的登录沿用 token 主体；只跟随未登录→已登录，普通快照不能把显式退出的引导页带回工作区。
    if (store.getState().view === "loading") checkInitialAccess();
    if (store.getState().view === "onboarding" && !launch && becameSignedIn) {
      checkingSubscription = false;
      store.setState({ skipped: false });
      enter();
    }
    // 托管模型扩展晚于初始化就绪（或撤销）时同步门禁状态：已登录且未授权则进入门禁，不再适用则放行回主界面。
    const gate = needsPostAuthGate();
    if (store.getState().view === "app" && signedIn && gate) {
      view("authorize-extension");
    }
    if (store.getState().view === "authorize-extension" && signedIn && !gate)
      view("app");
    if (
      snapshot?.user === null &&
      (store.getState().view === "select-subject" ||
        store.getState().view === "authorize-extension" ||
        (store.getState().view === "app" &&
          !hasOwnModels() &&
          !store.getState().skipped))
    )
      view("onboarding");
  }
  const unsubscribeExtension = subscribeManagedModelExtension(changed);
  const unsubscribeSubscriptions = subscribeSubscriptionProviders(checkInitialAccess);
  async function cancel(back: boolean) {
    if (disposed) return;
    const id = attempt;
    const shouldReturnToApp =
      back &&
      returnToApp &&
      (hasOwnModels() || store.getState().skipped);
    resetAttempt();
    store.setState({ opening: false, waiting: false, errorKey: "" });
    if (shouldReturnToApp) view("app");
    else if (back) view("onboarding");
    if (id)
      try {
        await services.auth.cancelSignIn(id);
      } catch (error) {
        logger.warn("[react:account-flow] cancel failed", error);
      }
  }
  async function startLogin() {
    if (disposed || launch || attempt) return;
    checkingSubscription = false;
    returnToApp = store.getState().view === "app";
    store.setState({ errorKey: "", opening: true, waiting: false });
    view("login");
    // 登录尝试用独立标识，不与窗口尺寸队列的代次混用。
    const identity = {};
    launch = identity;
    try {
      const result = await services.auth.startSignIn(dark() ? "dark" : "light");
      if (disposed || launch !== identity) {
        await services.auth.cancelSignIn(result.id);
        return;
      }
      attempt = result.id;
      // 快速回跳可能早于 startSignIn 回包，先补读最新快照；成功时不再打开过期页面。
      changed();
      if (attempt === result.id) {
        await services.openExternal(result.loginUrl);
        if (!disposed && launch === identity && attempt === result.id)
          store.setState({ waiting: true });
      }
    } catch (error) {
      if (!disposed && launch === identity) {
        const id = attempt;
        attempt = null;
        if (id)
          void services.auth
            .cancelSignIn(id)
            .catch((cause) =>
              logger.warn(
                "[react:account-flow] cancelling failed browser launch failed",
                cause,
              ),
            );
        store.setState({ errorKey: "onboarding.openFailed" });
        view("onboarding");
        logger.warn("[react:account-flow] starting login failed", error);
      }
    } finally {
      if (!disposed && launch === identity) {
        launch = null;
        store.setState({ opening: false });
      }
    }
  }
  return {
    store,
    changed,
    startLogin,
    initialize(options?: { allowSkipLogin?: boolean }) {
      if (disposed || initialized) return;
      initialized = true;
      lastSignedIn = !!account()?.user;
      store.setState({ allowSkipLogin: options?.allowSkipLogin ?? false });
      checkInitialAccess();
    },
    /** 仅在策略允许或本机已有自定义服务、可用订阅时允许跳过登录。 */
    skipLogin() {
      if (disposed || store.getState().view !== "onboarding") return;
      const needsModelSetup = !hasOwnModels();
      if (!store.getState().allowSkipLogin && needsModelSetup) return;
      checkingSubscription = false;
      resetAttempt();
      store.setState((current) => ({
        errorKey: "",
        opening: false,
        waiting: false,
        skipped: true,
        skipLandingToken: needsModelSetup
          ? current.skipLandingToken + 1
          : current.skipLandingToken,
      }));
      view("app");
    },
    cancel(back = true) {
      return cancel(back);
    },
    async confirmSubject(companyId: string | null) {
      if (
        disposed ||
        store.getState().switching ||
        store.getState().view !== "select-subject"
      )
        return;
      const userId = account()?.user?.id;
      store.setState({ switching: true });
      try {
        const user = await services.auth.switchCompany({ companyId });
        if (!disposed && account()?.user?.id === userId) enter(user);
      } catch (error) {
        if (!disposed)
          store.setState({
            errorKey:
              error instanceof AccountRemoteError && error.code === "keyringFailed"
                ? "onboarding.signInKeyringFailed"
                : "selectSubject.switchFailed",
          });
        logger.warn("[react:account-flow] choosing subject failed", error);
      } finally {
        if (!disposed) store.setState({ switching: false });
      }
    },
    continue() {
      if (disposed) return;
      if (!needsPostAuthGate()) view("app");
    },
    logout() {
      if (disposed) return;
      checkingSubscription = false;
      resetAttempt();
      store.setState({
        errorKey: "",
        opening: false,
        waiting: false,
        skipped: false,
      });
      view("onboarding");
    },
    settled() {
      return windowWrites;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeExtension();
      unsubscribeSubscriptions();
      launch = null;
      revision++;
      const id = attempt;
      attempt = null;
      if (id)
        void services.auth
          .cancelSignIn(id)
          .catch((error) =>
            logger.warn("[react:account-flow] disposal cancel failed", error),
          );
    },
  };
}

export type AppAccountFlow = ReturnType<typeof createAccountFlow>;
