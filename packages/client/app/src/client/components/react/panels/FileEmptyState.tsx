import type { ReactNode } from "react";
import { IconFolderOpen } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { revealInFileManagerKey } from "@/lib/reveal-label";
import { Button } from "@ftai/design-system";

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
      size="lg"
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

/** 空态里的「在 Finder / 资源管理器中显示」；跨平台自动选用对应文案。 */
export function RevealInFolderButton({ path }: { path: string }) {
  const app = useApplication(),
    { t } = useCoreMessages();
  return (
    <Button
      variant="outline"
      size="lg"
      className="gap-1.5"
      onClick={() =>
        void app.content
          .revealFile(path)
          .catch(() =>
            app.foundation.notices.showNotice(
              "error",
              t("sidePanel.tabMenu.file.revealFailed"),
            ),
          )
      }
    >
      <IconFolderOpen className="size-3.5" aria-hidden="true" />
      {t(revealInFileManagerKey())}
    </Button>
  );
}

/** 空态双操作组：默认应用打开 + 在 Finder / 资源管理器中显示。 */
export function FileFallbackActions({
  path,
  openLabel,
}: {
  path: string;
  openLabel: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <OpenExternalButton path={path} label={openLabel} />
      <RevealInFolderButton path={path} />
    </div>
  );
}
