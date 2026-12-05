import { useEffect } from "react";
import { useStore } from "zustand";
import { IconLogin2, IconLogout } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useInternalSsoAccountSection } from "@/lib/internal-sso-registry";
import { localizeVerdict } from "@/services/network-proxy.service";
import { FTAI_ACCOUNT_MANAGEMENT_URL } from "@/services/external-link.service";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { QuotaGroup } from "./QuotaGroup";
import { Button } from "@ftai/design-system";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import internalMark from "@/assets/company-mark.svg";
import internalMarkWhite from "@/assets/company-mark-white.svg";

/**
 * 内部用户标记，就是公司标识（矢量，与授权内部服务屏的图示同一份）。brand 为彩色原版（默认）；onPrimary 为白色版，
 * 只用于 primary 蓝底之上（实底按钮、选中的行），彩色版放在蓝底上会糊成一片。
 */
export function InternalUserMark({
  variant = "brand",
}: {
  variant?: "brand" | "onPrimary";
}) {
  const { t } = useCoreMessages();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <img
          src={variant === "onPrimary" ? internalMarkWhite : internalMark}
          className="h-3.5 w-auto shrink-0 select-none"
          role="img"
          aria-label={t("internalUser.markLabel")}
        />
      </TooltipTrigger>
      <TooltipContent>{t("internalUser.markTooltip")}</TooltipContent>
    </Tooltip>
  );
}
export function AccountSettings() {
  const app = useApplication(),
    personal = app.personalSettings!,
    state = useStore(personal.store),
    registryAccountSection = useInternalSsoAccountSection(),
    SsoAccountSection =
      registryAccountSection ?? personal.services.sso?.AccountSection ?? null,
    account = useStore(app.identity, (state) => state.account),
    messages = useCoreMessages(),
    { t } = messages,
    shell = useShell();
  const identity = JSON.stringify([
    account?.user?.id,
    account?.user?.activeCompanyId,
  ]);
  useEffect(() => {
    void personal.loadAccount();
  }, [personal, identity]);
  // 读不到状态或名单时按未连接、空名单呈现，「未知」只在数据源页区分。
  const user = account?.user,
    sso = state.sso ?? { connected: false },
    origins = state.origins ?? [],
    probeSummaries = Object.fromEntries(
      Object.entries(state.probes).map(([item, probe]) => [
        item,
        {
          verdictText: t(localizeVerdict(probe.verdict)),
          proxyRelated: Boolean(probe.proxyRelated),
        },
      ]),
    );
  return (
    <SettingsPage
      title={t("settings.account.title")}
      description={t("settings.account.description")}
    >
      <SettingsGroup title={t("settings.account.rowTitle")}>
        <SettingsRow
          title={
            user
              ? user.name || user.email || t("settings.userFallback")
              : t("settings.account.signIn")
          }
          description={
            user
              ? user.email || t("settings.account.signedIn")
              : t("settings.account.signedOutDescription")
          }
          action={
            <>
              {/* 仅登录态展示「账户管理」，未登录时只保留「登录」主操作。 */}
              {user && (
                <Button
                  variant="outline"
                  size="lg"
                  className="h-8 shrink-0 gap-2 px-3"
                  onClick={() => {
                    void personal.services
                      .openExternal(FTAI_ACCOUNT_MANAGEMENT_URL)
                      .catch(() =>
                        app.foundation.notices.showNotice(
                          "error",
                          t("shell.preferenceSaveFailed"),
                        ),
                      );
                  }}
                >
                  {t("settings.account.management")}
                </Button>
              )}
              <Button
                variant={user ? "outline" : "primary"}
                size="lg"
                className={user ? "h-8 shrink-0 gap-2 px-3" : "h-8 gap-2 px-3"}
                disabled={state.busy}
                onClick={() => {
                  void (user ? personal.logout() : personal.startLogin());
                }}
              >
                {user ? (
                  <IconLogout className="size-4" />
                ) : (
                  <IconLogin2 className="size-4" />
                )}
                {t(
                  user ? "settings.account.signOut" : "settings.account.signIn",
                )}
              </Button>
            </>
          }
        />
      </SettingsGroup>
      {user && <QuotaGroup />}
      {/* 企业 SSO 区块由可选的内部 SSO 插件注册提供；开源默认构建不注册，自动隐藏。 */}
      {account?.internal && SsoAccountSection && (
        <SsoAccountSection
          status={sso}
          state={state.ssoState}
          origins={origins}
          originsSaving={state.originsSaving}
          probes={probeSummaries}
          probing={state.probing}
          locale={messages.locale()}
          identityKey={identity}
          connect={() => {
            void personal.ssoAction("connect");
          }}
          disconnect={() => {
            void personal.ssoAction("disconnect");
          }}
          cancel={() => {
            void personal.cancelSso();
          }}
          setOrigins={(next) => personal.setOrigins(next)}
          probe={(item) => {
            void personal.probe(item);
          }}
          openNetworkSettings={() => shell.openSettings("network")}
        />
      )}
    </SettingsPage>
  );
}
