import { useStore } from "zustand";
import { IconInfoCircle } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { WorkspaceBanner } from "./ui/WorkspaceBanner";

/** 以安全模式启动时一直在的提示：说明有功能停用，点「查看」到主进程的说明页恢复正常启动。 */
export function SafeModeBanner() {
  return useApplication().lifeline ? <Banner /> : null;
}

function Banner() {
  const lifeline = useApplication().lifeline!, { t } = useCoreMessages();
  const { safeMode } = useStore(lifeline.store);
  if (!safeMode) return null;
  return (
    <WorkspaceBanner
      label={t("safeMode.label")}
      icon={<IconInfoCircle className="text-muted-foreground" />}
      action={{ label: t("safeMode.view"), onClick: lifeline.showSafeMode }}
    >
      {t("safeMode.message")}
    </WorkspaceBanner>
  );
}
