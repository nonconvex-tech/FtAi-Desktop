import { useStore } from "zustand";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { Confirmation } from "./common";
export function CapabilityDeepLinks() {
  const app = useApplication();
  return app.capabilityLinks ? <Links /> : null;
}
function Links() {
  const links = useApplication().capabilityLinks!,
    { t } = useCoreMessages(),
    state = useStore(links.store),
    pending = state.pending;
  const installBusy = useStore(useApplication().capabilities!.store, (state) =>
    state.busy.has("install:skill"),
  );
  if (!pending) return null;
  const origin = pending.step === "origin";
  // 两步各是一个对话框（按步骤换 key），先关后开。
  // 带 Origin 的安装确认读「继续」：后面还有授权一步；授权的取消读「取消安装」：取消即整个请求作废。
  return (
    <Confirmation
      key={pending.step}
      title={t(
        origin ? "skillDeepLink.originTitle" : "skillDeepLink.installTitle",
        { name: pending.request.name },
      )}
      description={t(
        origin
          ? "skillDeepLink.originDescription"
          : "skillDeepLink.installDescription",
      )}
      detail={origin ? pending.request.origin : pending.request.url}
      action={t(
        origin
          ? "skillDeepLink.originConfirm"
          : pending.request.origin
            ? "skillDeepLink.installContinue"
            : "skillDeepLink.install",
      )}
      cancelText={origin ? t("skillDeepLink.originCancel") : undefined}
      busy={state.busy || installBusy}
      onClose={() => links.dismiss()}
      onConfirm={() => void links.confirm()}
    />
  );
}
