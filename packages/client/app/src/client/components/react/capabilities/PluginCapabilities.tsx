import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconAlertTriangle, IconLoader2 } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { DANGEROUS_CAPABILITIES, capabilityMessageKey, grantsForUser, sortedCapabilities } from "@/lib/plugin-capabilities";
import { cn } from "@/lib/utils";
import type { PublishedPlugin } from "@/services/plugin-manager.service";
import type { Capability, GrantRequest } from "@/services/plugin-trust.service";
import type { ReactPluginTrust } from "@/stores/react/plugin-trust";
import { Button } from "../ui/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";

/**
 * 插件声明的能力（docs/rust-host/plugin-capabilities.md）在界面上的三处：详情页的「能力」一节、安装确认里的清单，以及按包名
 * 安装商店外插件时的强提示。放行由宿主核对，这里只显示。
 */

type Translate = ReturnType<typeof useCoreMessages>["t"];

/** 能力的名称；本版本不认识的原样显示。 */
export function capabilityLabel(capability: string, t: Translate): string {
  const key = capabilityMessageKey(capability);
  return key ? t(`capabilityCenter.tsPlugins.capabilities.items.${key}`) : capability;
}

/**
 * 能力清单：`capabilities` 为 null 是按旧版契约开发、不用声明的插件，宿主当作全部声明了。每项一行，名称下面一句说明它能做什么，
 * 用户不用懂接口也能判断；危险的标「需你允许」（插件用到时才弹框问，安装时不用做什么），给了 `plugin` 时（装着的插件）
 * 改标授权状态，能撤销。末尾一句固定说明：声明只约束宿主的接口，不是隔离。
 */
export function CapabilityList({
  capabilities,
  plugin,
}: {
  capabilities: readonly string[] | null;
  plugin?: string;
}) {
  const { pluginTrust } = useApplication();
  return plugin && pluginTrust ? (
    <InstalledCapabilities capabilities={capabilities} plugin={plugin} access={pluginTrust} />
  ) : (
    <Capabilities capabilities={capabilities} />
  );
}

/**
 * 装着的插件：危险项按「插件权限」里的授权标状态，进页面时读一次授权。按用户记的授权（FTShare 令牌）只看当前用户的，撤销时
 * 带上这位用户。
 */
function InstalledCapabilities({
  capabilities,
  plugin,
  access,
}: {
  capabilities: readonly string[] | null;
  plugin: string;
  access: ReactPluginTrust;
}) {
  const app = useApplication(),
    { trust, busy } = useStore(access.store),
    user = useStore(app.identity, (state) => state.account?.user?.id);
  useEffect(() => {
    void access.refresh();
  }, [access]);
  const grants = grantsForUser(trust?.grants ?? [], user).filter((grant) => grant.plugin === plugin);
  const grantOf = (capability: string) => grants.find((grant) => grant.capability === capability);
  return (
    <Capabilities
      capabilities={capabilities}
      granted={(capability) => !!grantOf(capability)}
      busy={busy}
      onRevoke={(capability) => void access.revoke(plugin, capability as Capability, grantOf(capability)?.user)}
    />
  );
}

function Capabilities({
  capabilities,
  granted,
  busy = false,
  onRevoke,
}: {
  capabilities: readonly string[] | null;
  granted?(capability: string): boolean;
  busy?: boolean;
  onRevoke?(capability: string): void;
}) {
  const { t } = useCoreMessages();
  return (
    <div className="grid gap-2">
      {capabilities === null ? (
        <p className="text-sm leading-6 text-muted-foreground">{t("capabilityCenter.tsPlugins.capabilities.undeclared")}</p>
      ) : capabilities.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("capabilityCenter.tsPlugins.capabilities.none")}</p>
      ) : (
        // 同列表型弹窗的内嵌卡片（docs/specs/ui/settings.md「列表尾部操作行与列表型弹窗」）
        <ul className="divide-y divide-border/60 rounded-surface-inner border border-border/70 bg-card">
          {sortedCapabilities(capabilities).map((capability) => {
            const key = capabilityMessageKey(capability);
            const dangerous = DANGEROUS_CAPABILITIES.has(capability);
            const allowed = dangerous && !!granted?.(capability);
            return (
              <li key={capability} className="flex items-center gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{capabilityLabel(capability, t)}</p>
                  {key && (
                    <p className="text-xs leading-5 text-muted-foreground">
                      {t(`capabilityCenter.tsPlugins.capabilities.descriptions.${key}`)}
                    </p>
                  )}
                </div>
                {dangerous && (
                  <span
                    className={cn(
                      "shrink-0 rounded-md px-1.5 py-0.5 text-2xs font-medium",
                      allowed ? "bg-success/10 text-success" : "bg-warning/10 text-warning",
                    )}
                  >
                    {t(
                      allowed
                        ? "capabilityCenter.tsPlugins.capabilities.allowed"
                        : "capabilityCenter.tsPlugins.capabilities.asks",
                    )}
                  </span>
                )}
                {allowed && onRevoke && (
                  <Button
                    variant="outline"
                    size="xs"
                    className="shrink-0"
                    disabled={busy}
                    onClick={() => onRevoke(capability)}
                  >
                    {t("capabilityCenter.tsPlugins.capabilities.revoke")}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs leading-5 text-muted-foreground">{t("capabilityCenter.tsPlugins.capabilities.boundary")}</p>
    </div>
  );
}

/**
 * 第一次装某个包之前的确认（docs/features/ts-plugin-market.md 产品约束 17）。市场里的版本照旧是信任提示，另外列出声明的能力；要装的
 * 「包名@版本」不在市场上时（`offMarket`）换成警告样式：列出源上的发布信息（`published` 还在取时为 undefined，取不到时为
 * null，取不到的项不列），勾选「我了解风险」之后才能安装。
 */
export function InstallPluginDialog({
  name,
  offMarket,
  capabilities,
  published,
  onClose,
  onConfirm,
}: {
  name: string;
  offMarket: boolean;
  /** 要装的版本声明的能力；不知道（商店外、还没取到或没有精确版本）时为 undefined，不列这一项。 */
  capabilities: readonly string[] | null | undefined;
  published?: PublishedPlugin | null;
  onClose(): void;
  onConfirm(): void;
}) {
  const { t, locale } = useCoreMessages(),
    [understood, setUnderstood] = useState(false);
  const rows = offMarket && published
    ? [
        [t("capabilityCenter.tsPlugins.package"), name],
        published.version && [t("capabilityCenter.tsPlugins.offMarket.version"), published.version],
        published.publisher && [t("capabilityCenter.tsPlugins.offMarket.publisher"), published.publisher],
        published.publishedAt && [
          t("capabilityCenter.tsPlugins.offMarket.publishedAt"),
          new Date(published.publishedAt).toLocaleString(locale()),
        ],
      ].filter((row): row is [string, string] => !!row)
    : [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {offMarket
              ? t("capabilityCenter.tsPlugins.offMarket.title")
              : t("settings.pluginManager.confirmInstall.title", { name })}
          </DialogTitle>
          <DialogDescription asChild>
            {offMarket ? (
              <div className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning">
                <IconAlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span>{t("capabilityCenter.tsPlugins.offMarket.warning")}</span>
              </div>
            ) : (
              <p>{t("settings.pluginManager.confirmInstall.description")}</p>
            )}
          </DialogDescription>
        </DialogHeader>
        {offMarket && published === undefined && (
          <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
            <IconLoader2 className="size-3.5 animate-spin" />
            {t("capabilityCenter.tsPlugins.offMarket.loading")}
          </p>
        )}
        {!!rows.length && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </div>
            ))}
          </dl>
        )}
        {capabilities !== undefined && (
          <div className="grid gap-2">
            <p className="text-sm font-medium">{t("capabilityCenter.tsPlugins.capabilities.title")}</p>
            <CapabilityList capabilities={capabilities} />
          </div>
        )}
        {offMarket && (
          <label className="flex cursor-pointer items-start gap-2.5 text-sm">
            <input
              type="checkbox"
              className="soft-ring mt-0.5 size-4 shrink-0 cursor-pointer rounded-sm accent-primary focus-visible:soft-ring-active"
              checked={understood}
              onChange={(event) => setUnderstood(event.target.checked)}
            />
            <span>{t("capabilityCenter.tsPlugins.offMarket.understood")}</span>
          </label>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button disabled={offMarket && !understood} onClick={onConfirm}>
            {offMarket
              ? t("capabilityCenter.tsPlugins.offMarket.action")
              : t("settings.pluginManager.confirmInstall.action")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 插件要用一项还没授权的危险能力时的询问（docs/rust-host/plugin-capabilities.md「危险能力的按插件授权」）：
 * 宿主推来的请求按到达顺序一次弹一个。宿主最多等 60 秒，到时撤回、这里随之收起；关掉弹框按拒绝。
 */
export function GrantRequestPrompt() {
  const { pluginTrust } = useApplication();
  return pluginTrust ? <GrantRequestDialog access={pluginTrust} /> : null;
}

/** 请求的标题与说明：切到完全访问写明是哪个对话，FTShare 令牌写明会以用户的账号访问、消耗套餐额度。 */
function useRequestText(request: GrantRequest | undefined): { title: string; description: string } | null {
  const app = useApplication(),
    { t } = useCoreMessages();
  if (!request) return null;
  if (request.capability === "ftshare.token") {
    return {
      title: t("capabilityCenter.tsPlugins.ftshareToken.title"),
      description: t("capabilityCenter.tsPlugins.ftshareToken.description", { plugin: request.plugin }),
    };
  }
  const session =
    (request.sessionId && app.workspace.getSession(request.sessionId)?.title) ||
    t("capabilityCenter.tsPlugins.fullAccess.untitled");
  return {
    title: t("capabilityCenter.tsPlugins.fullAccess.title"),
    description: t("capabilityCenter.tsPlugins.fullAccess.description", { plugin: request.plugin, session }),
  };
}

function GrantRequestDialog({ access }: { access: ReactPluginTrust }) {
  const { t } = useCoreMessages(),
    request = useStore(access.store, (state) => state.requests[0]),
    answering = useStore(access.store, (state) => state.answering),
    text = useRequestText(request);
  if (!request || !text) return null;
  const busy = answering === request.id;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) void access.answer(request.id, "deny");
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
          <DialogDescription>{text.description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => void access.answer(request.id, "deny")}>
            {t("capabilityCenter.tsPlugins.grantRequest.deny")}
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => void access.answer(request.id, "always")}>
            {t("capabilityCenter.tsPlugins.grantRequest.always")}
          </Button>
          <Button disabled={busy} onClick={() => void access.answer(request.id, "once")}>
            {t("capabilityCenter.tsPlugins.grantRequest.once")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
