import type { ReactNode } from "react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { Button } from "../ui/Button";

/** 文件查看与文档预览共用的空态外壳：图标、说明与操作纵向居中。 */
export function FileEmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted-foreground"
    >
      {children}
    </div>
  );
}

/** 空态里的「用系统默认应用打开」；失败时提示打开失败。 */
export function OpenExternalButton({ path, label }: { path: string; label: string }) {
  const app = useApplication(),
    { t } = useCoreMessages();
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() =>
        void app.content
          .openExternalPath(path)
          .catch(() =>
            app.foundation.notices.showNotice(
              "error",
              t("externalResource.errors.openFailed"),
            ),
          )
      }
    >
      {label}
    </Button>
  );
}
