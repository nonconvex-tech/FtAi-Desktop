import { useStore } from "zustand";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { localizedTextOf } from "@/lib/localized-text";
import type { ReactCredentialStore } from "@/stores/react/credential-store";
import { Button } from "./ui/Button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/Dialog";
import { Notice } from "./ui/Notice";
import { Spinner } from "./ui/Spinner";
import { WorkspaceBanner } from "./ui/WorkspaceBanner";

/** 登录信息这次存不下来时的提示。`page` 在登录页上，`banner` 在工作区顶部；存得下来时什么都没有。 */
export function CredentialStoreNotice({ place }: { place: "page" | "banner" }) {
  const { credentialStore } = useApplication();
  return credentialStore ? <Content credentials={credentialStore} place={place} /> : null;
}

function Content({ credentials, place }: { credentials: ReactCredentialStore; place: "page" | "banner" }) {
  const { state, busy } = useStore(credentials.store);
  const { t } = useCoreMessages();
  if (state.kind === "saved") return null;
  const locked = state.why === "locked";
  const title = t(locked ? "credentialStore.locked" : "credentialStore.system");
  // 读不出来的那份可以不要；系统不让存就只有再试
  const action = {
    label: t(locked ? "credentialStore.resolve" : "common.retry"),
    onClick: () => {
      void (locked ? credentials.review() : credentials.retry());
    },
  };
  if (place === "banner") {
    return (
      <WorkspaceBanner label={title} icon={<IconAlertTriangle className="text-warning" />} action={action}>
        {t(locked ? "credentialStore.lockedBanner" : "credentialStore.systemBanner")}
      </WorkspaceBanner>
    );
  }
  return (
    <Notice
      tone="warning"
      title={title}
      className="window-no-drag select-text"
      action={
        <Button variant="ghost" size="xs" disabled={busy} onClick={action.onClick}>
          {action.label}
        </Button>
      }
    >
      {t("credentialStore.temporary")}
    </Notice>
  );
}

/** 「处理」打开的确认框。登录页与工作区同时挂着，框只在它们外面放一份。 */
export function CredentialStoreDialog() {
  const { credentialStore } = useApplication();
  return credentialStore ? <StartOverDialog credentials={credentialStore} /> : null;
}

/** 重新保存之前说清楚：哪些要重新填，本机哪些内容会打不开。 */
function StartOverDialog({ credentials }: { credentials: ReactCredentialStore }) {
  const { confirming, busy } = useStore(credentials.store);
  const { t } = useCoreMessages();
  const loses = confirming?.some(({ outcome }) => outcome !== "kept") ?? false;
  return (
    <Dialog open={confirming !== null} onOpenChange={(open) => { if (!open) credentials.cancel(); }}>
      {/* 登录页的窗口比框还窄 */}
      <DialogContent className="w-[calc(100%-2rem)]">
        <DialogHeader>
          <DialogTitle>{t("credentialStore.startOver.title")}</DialogTitle>
          <DialogDescription>{t("credentialStore.startOver.description")}</DialogDescription>
        </DialogHeader>
        {confirming !== null && confirming.length > 0 && (
          <Notice
            tone={loses ? "danger" : "info"}
            title={confirming.map(({ name, outcome }) => (
              <div key={name.en}>{t(`credentialStore.startOver.${outcome}`, { name: localizedTextOf(name) })}</div>
            ))}
          />
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" disabled={busy} onClick={() => { void credentials.retry(); }}>
            {t("credentialStore.startOver.retry")}
          </Button>
          <Button variant={loses ? "destructive" : "default"} disabled={busy} onClick={() => { void credentials.startOver(); }}>
            {busy && <Spinner />}
            {t("credentialStore.startOver.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
