import { createStore } from "zustand/vanilla";
import type { AccountSnapshot } from "@/services/auth.service";
import type * as DeepLinks from "@/services/deep-link.service";
import type { networkProxyService } from "@/services/network-proxy.service";
import {
  parseSkillDeepLink,
  getSkillDeepLinkAccess,
  type SkillDeepLinkRequest,
} from "@/lib/skill-deep-link";
import type { ReactCapabilities } from "./capabilities";
import type { NoticeController } from "./notices";
import { capabilityError } from "./capabilities";

export interface CapabilityLinkServices {
  onUrls: typeof DeepLinks.onDeepLinkUrls;
  takePending: typeof DeepLinks.takePendingDeepLinks;
  onboardingRequired: typeof DeepLinks.showDeepLinkOnboardingRequired;
  origins: () => Promise<string[]>;
  setOrigins: (origins: string[]) => Promise<string[]>;
  probe: typeof networkProxyService.probe;
}
/** 确认链绑定接收时的账号与主体；两步之间换人立即作废，不将旧授权/安装交给下一位。 */
export function createCapabilityLinks(
  services: CapabilityLinkServices,
  cap: ReactCapabilities,
  account: () => AccountSnapshot | null,
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    pending: null as {
      request: SkillDeepLinkRequest;
      identity: string;
      step: "install" | "origin";
    } | null,
    busy: false,
  }));
  let disposed = false,
    revision = 0,
    stop: (() => void) | undefined,
    connected = false,
    initializing = true;
  const identity = () => {
    const user = account()?.user;
    return user
      ? JSON.stringify([user.id, user.activeCompanyId ?? null])
      : null;
  };
  const received = new Set<string>();
  function access(request: SkillDeepLinkRequest) {
    return getSkillDeepLinkAccess(
      request,
      account()?.user ?? null,
      !!account()?.user,
    );
  }
  function route(urls: string[]) {
    if (disposed) return;
    for (const url of urls) {
      const parsed = parseSkillDeepLink(url);
      if (parsed.kind === "ignored") continue;
      if (initializing) received.add(url);
      if (!identity()) {
        void services.onboardingRequired();
        continue;
      }
      if (parsed.kind === "invalid") {
        notices.showNotice("error", t("skillDeepLink.invalid"));
        continue;
      }
      if (access(parsed.request) !== "allowed") {
        notices.showNotice("error", t("skillDeepLink.originInternalOnly"));
        continue;
      }
      revision++;
      store.setState({
        pending: {
          request: parsed.request,
          identity: identity()!,
          step: "install",
        },
      });
    }
  }
  function valid(
    pending: NonNullable<ReturnType<typeof store.getState>["pending"]>,
  ) {
    return (
      !disposed &&
      identity() === pending.identity &&
      access(pending.request) === "allowed"
    );
  }
  return {
    store,
    route,
    async connect() {
      if (disposed || connected) return;
      connected = true;
      stop = services.onUrls(route);
      try {
        const pending = await services.takePending();
        if (!disposed)
          route((pending ?? []).filter((url) => !received.has(url)));
      } finally {
        initializing = false;
        received.clear();
      }
    },
    accountChanged() {
      revision++;
      if (store.getState().busy) cap.cancelInstall("skill");
      store.setState({ pending: null });
    },
    dismiss() {
      revision++;
      store.setState({ pending: null });
    },
    async confirm() {
      const pending = store.getState().pending;
      if (
        !pending ||
        store.getState().busy ||
        cap.store.getState().busy.has("install:skill")
      )
        return;
      if (!valid(pending)) {
        store.setState({ pending: null });
        notices.showNotice("error", t("skillDeepLink.originPermissionChanged"));
        return;
      }
      if (pending.step === "install" && pending.request.origin) {
        store.setState({ pending: { ...pending, step: "origin" } });
        return;
      }
      // 确认即关闭确认框，授权与安装在后台进行；期间到达的新链接照常弹框，
      // 由 busy 挡住重复确认。结果提示仍按本次代际与身份判断，换人或来了新链接就不再提示。
      const token = ++revision;
      store.setState({ busy: true, pending: null });
      try {
        if (pending.request.origin) {
          const origins = await services.origins();
          if (!valid(pending) || token !== revision) return;
          await services.setOrigins([
            ...new Set([...origins, pending.request.origin]),
          ]);
          if (!valid(pending) || token !== revision) return;
        }
        await cap.installSkill({
          type: "document",
          name: pending.request.name,
          url: pending.request.url,
        });
        if (!valid(pending) || token !== revision) return;
        notices.showNotice(
          "success",
          t("capabilityCenter.skills.installedNotice", {
            name: pending.request.name,
          }),
        );
        if (pending.request.origin)
          void services
            .probe(pending.request.origin)
            .then((result) => {
              if (
                valid(pending) &&
                token === revision &&
                result.verdict !== "reachable"
              )
                notices.showNotice(
                  "error",
                  t("skillDeepLink.originUnreachable", {
                    origin: pending.request.origin,
                  }),
                );
            })
            .catch(() => {});
      } catch (error) {
        if (valid(pending) && token === revision)
          notices.showNotice("error", capabilityError(error, t));
      } finally {
        if (!disposed) store.setState({ busy: false });
      }
    },
    dispose() {
      disposed = true;
      revision++;
      stop?.();
      received.clear();
      store.setState({ pending: null });
    },
  };
}
