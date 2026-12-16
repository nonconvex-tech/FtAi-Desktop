import { useStore } from "zustand";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { Confirmation } from "./common";
export function CapabilityDeepLinks() {
  const app = useApplication();
  return app.capabilityLinks ? <Links /> : null;
}
function Links() {
  const app = useApplication(),
    links = app.capabilityLinks!,
    { t } = useCoreMessages(),
    state = useStore(links.store),
    installBusy = useStore(app.capabilities!.store, (capabilities) =>
      capabilities.busy.has("install:skill"),
    ),
    pending = state.pending;
  if (!pending) return null;
  const { request } = pending;
  // 两步各是一个对话框（按步骤换 key），先关后开。
  // 带 Origin 的安装确认读「继续」：后面还有授权一步；授权的取消读「取消安装」：取消即整个请求作废。
  const copy = pending.step === "origin"
    ? {
        title: t("skillDeepLink.originTitle", { name: request.name }),
        description: t("skillDeepLink.originDescription"),
        detail: request.origin,
        action: t("skillDeepLink.originConfirm"),
        cancelText: t("skillDeepLink.originCancel"),
      }
    : {
        title: t("skillDeepLink.installTitle", { name: request.name }),
        description: t("skillDeepLink.installDescription"),
        detail: request.url,
        action: t(request.origin ? "skillDeepLink.installContinue" : "skillDeepLink.install"),
        cancelText: undefined,
      };
  return (
    <Confirmation
      key={pending.step}
      {...copy}
      busy={state.busy || installBusy}
      onClose={() => links.dismiss()}
      onConfirm={() => void links.confirm()}
    />
  );
}
