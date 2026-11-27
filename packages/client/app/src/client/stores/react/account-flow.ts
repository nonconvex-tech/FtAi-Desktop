import { isInternalUser } from "@/lib/internal-user";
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
    /** 本次会话已显式跳过登录，防止后台快照在尚未添加自定义模型前把用户弹回欢迎页。 */
    skipped: false,
    /** 每次以零自定义模型状态跳过登录时递增，供外壳一次性打开「设置 → 模型」。 */
    skipLandingToken: 0,
  }));
  let lastSignedIn = false;
  let disposed = false,
    initialized = false,
    attempt: string | null = null,
    launching = false,
    returnToApp = false,
    revision = 0,
    windowWrites = Promise.resolve();
  function view(next: AccountView) {
    if (disposed) return;
    store.setState({ view: next });
    const request = ++revision;
    windowWrites = windowWrites
      .then(async () => {
        if (disposed || request !== revision || !services.window) return;
        const main = next === "app";
        // 主界面的最小尺寸照 Codex（480×600）；登录页沿用自己的小窗口。
        await services.window.setMinimumSize({
          width: main ? 480 : 400,
          height: main ? 600 : 500,
        });
        if (disposed || request !== revision) return;
        if (!main) await services.window.setSize({ width: 400, height: 600 });
        else {
          const size = await services.window.getSize();
          if (
            !disposed &&
            request === revision &&
            (size.width < 600 || size.height < 600)
          )
            await services.window.setSize({ width: 1280, height: 800 });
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
    if (store.getState().view === "onboarding" && !launching && becameSignedIn) {
      store.setState({ skipped: false });
      enter();
    }
    // 托管模型扩展晚于初始化就绪（或撤销）时同步门禁状态：已登录且未授权则进入门禁，不再适用则放行回主界面。
    const ext = getManagedModelExtension();
    const ctx = accountContext();
    if (store.getState().view === "app" && signedIn && needsPostAuthGate()) {
      view("authorize-extension");
    }
    if (
      store.getState().view === "authorize-extension" &&
      snapshot?.user &&
      (!ext?.PostAuthGate || !ext.isApplicable(ctx))
    )
      view("app");
    if (
      snapshot?.user === null &&
      (store.getState().view === "select-subject" ||
        store.getState().view === "authorize-extension" ||
        (store.getState().view === "app" &&
          !hasCustomProviders() &&
          !store.getState().skipped))
    )
      view("onboarding");
  }
  const unsubscribeExtension = subscribeManagedModelExtension(() => {
    changed();
  });
  async function cancel(back: boolean) {
    if (disposed) return;
    const id = attempt;
    const shouldReturnToApp =
      back &&
      returnToApp &&
      (hasCustomProviders() || store.getState().skipped);
    attempt = null;
    launching = false;
    returnToApp = false;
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
    if (disposed || launching || attempt) return;
    launching = true;
    returnToApp = store.getState().view === "app";
    const request = ++revision;
    store.setState({ errorKey: "", opening: true, waiting: false });
    view("login");
    // view 自身也推进窗口请求代次，登录尝试用独立标识，不与窗口尺寸队列混用。
    const identity = {};
    activeLaunch = identity;
    try {
      const result = await services.auth.startSignIn(dark() ? "dark" : "light");
      if (disposed || activeLaunch !== identity || !launching) {
        await services.auth.cancelSignIn(result.id);
        return;
      }
      attempt = result.id;
      // 快速回跳可能早于 startSignIn 回包，先补读最新快照；成功时不再打开过期页面。
      changed();
      if (attempt === result.id) {
        await services.openExternal(result.loginUrl);
        if (!disposed && activeLaunch === identity && attempt === result.id)
          store.setState({ waiting: true });
      }
    } catch (error) {
      if (!disposed && activeLaunch === identity) {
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
        logger.warn("[react:account-flow] starting login failed", {
          request,
          error,
        });
      }
    } finally {
      if (!disposed && activeLaunch === identity) {
        launching = false;
        store.setState({ opening: false });
      }
    }
  }
  let activeLaunch: object | null = null;
  return {
    store,
    changed,
    startLogin,
    initialize(options?: { allowSkipLogin?: boolean }) {
      if (disposed || initialized) return;
      initialized = true;
      lastSignedIn = !!account()?.user;
      store.setState({ allowSkipLogin: options?.allowSkipLogin ?? false });
      if (account()?.user || hasCustomProviders()) enter();
      else view("onboarding");
    },
    /** 跳过登录进入主界面（BYOK）；仅在策略允许或本机已有自定义模型时生效。 */
    skipLogin() {
      if (disposed || store.getState().view !== "onboarding") return;
      if (!store.getState().allowSkipLogin && !hasCustomProviders()) return;
      activeLaunch = null;
      attempt = null;
      launching = false;
      returnToApp = false;
      const needsModelSetup = !hasCustomProviders();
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
      activeLaunch = null;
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
      const ext = getManagedModelExtension();
      if (!ext || !ext.isApplicable(accountContext()) || ext.isAuthorized()) {
        view("app");
      }
    },
    logout() {
      if (disposed) return;
      activeLaunch = null;
      attempt = null;
      launching = false;
      returnToApp = false;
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
      activeLaunch = null;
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
