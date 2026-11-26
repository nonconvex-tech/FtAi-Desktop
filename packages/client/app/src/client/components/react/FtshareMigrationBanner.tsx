import { useStore } from "zustand";
import { IconInfoCircle } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import type { FtshareDisabledItem } from "@/stores/react/ftshare-migration";
import { WorkspaceBanner } from "./ui/WorkspaceBanner";

function formatDisabledItems(
  items: readonly FtshareDisabledItem[],
  locale: string,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  const parts = items.map((item) =>
    t(`dataSources.ftshareMigration.itemKind.${item.kind}`, {
      name: item.label,
    }),
  );
  if (parts.length <= 1) return parts[0] ?? "";
  if (typeof Intl !== "undefined" && typeof Intl.ListFormat === "function") {
    try {
      return new Intl.ListFormat(locale, {
        style: "long",
        type: "conjunction",
      }).format(parts);
    } catch {
      // 回退到基础拼接。
    }
  }
  return parts.join(", ");
}

/**
 * FTShare 内置数据源一次性迁移提示横幅：
 * 仅在自动停用了冲突的 Skill / MCP / 能力包时以轻量信息条展示，直到用户显式关闭。
 * 几何与关闭交互遵守 docs/specs/ui/auth-and-misc.md「主内容区横幅」。
 */
export function FtshareMigrationBanner() {
  return useApplication().ftshareMigration ? <Banner /> : null;
}

function Banner() {
  const controller = useApplication().ftshareMigration!,
    { t, locale } = useCoreMessages();
  useStore(controller.store);
  const banner = controller.banner();
  if (!banner) return null;
  const items = formatDisabledItems(banner.disabled, locale(), t);
  const text = t(
    "dataSources.ftshareMigration.message",
    { items },
    banner.disabled.length,
  );
  return (
    <WorkspaceBanner
      label={t("dataSources.ftshareMigration.label")}
      icon={<IconInfoCircle className="text-muted-foreground" />}
      dismiss={{
        label: t("dataSources.ftshareMigration.dismiss"),
        onClick: () => {
          void controller.dismiss();
        },
      }}
    >
      {text}
    </WorkspaceBanner>
  );
}
