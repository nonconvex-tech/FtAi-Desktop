import { useMemo } from "react";
import { useApplication } from "./useApplication";
import { useCoreMessages } from "./useCoreMessages";

/** 对本地文件的常用操作，成败都用提示告诉用户；返回是否成功。 */
export function useFileActions() {
  const { content, foundation } = useApplication(),
    { t } = useCoreMessages();
  return useMemo(() => {
    const report = (run: Promise<unknown>, failed: string, done?: string) =>
      run.then(
        () => {
          if (done) foundation.notices.showNotice("success", t(done));
          return true;
        },
        () => {
          foundation.notices.showNotice("error", t(failed));
          return false;
        },
      );
    return {
      copyPath: (path: string) =>
        report(
          content.copy(path),
          "sidePanel.tabMenu.file.copyPathFailed",
          "sidePanel.tabMenu.file.pathCopied",
        ),
      copyText: (text: string) =>
        report(
          content.copy(text),
          "sidePanel.file.copyContentsFailed",
          "sidePanel.file.contentsCopied",
        ),
      copyImage: (src: string) =>
        report(
          content.copyImage(src),
          "sidePanel.file.copyImageFailed",
          "sidePanel.file.imageCopied",
        ),
      reveal: (path: string) =>
        report(content.revealFile(path), "sidePanel.tabMenu.file.revealFailed"),
    };
  }, [content, foundation, t]);
}
