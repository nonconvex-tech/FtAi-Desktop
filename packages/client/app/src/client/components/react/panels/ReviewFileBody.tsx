import { memo, useEffect, useState, type RefObject } from "react";
import { useStore } from "zustand";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import type { ChangeViewOptions } from "@/lib/change-view-options";
import type { Review, ReviewEntry } from "@/stores/react/review";
import { Markdown } from "../chat/Markdown";
import { LoadingRow } from "../ui/LoadingRow";
import { Notice } from "../ui/Notice";
import { Placeholder } from "../ui/Placeholder";
import { DiffContent } from "./DiffContent";

/** 一个改动文件展开后的内容：能预览的（图片、PDF、Markdown）显示预览，其余显示差异。挂载期间才读取。 */
export const ReviewFileBody = memo(function ReviewFileBody({
  entry,
  review,
  ownerId,
  scroller,
  visible,
  options,
  searchQuery,
}: {
  entry: ReviewEntry;
  review: Review;
  ownerId: string;
  scroller: RefObject<HTMLElement>;
  visible: boolean;
  options: ChangeViewOptions;
  searchQuery: string;
}) {
  const { t } = useCoreMessages(),
    file = useStore(review.store, (s) => s.files.get(entry.path)),
    contents = file?.contents,
    // 记录加载失败的预览内容：内容变化后自然不再视为失败。
    [failedPreview, setFailedPreview] = useState<string>();
  useEffect(() => review.want(entry.path), [review, entry.path]);
  if (file?.error)
    return review.context.scope === "lastTurn" ? (
      <p className="px-3 py-4 text-xs text-muted-foreground">
        {t("changes.diff.unavailable")}
      </p>
    ) : (
      <Notice tone="danger" title={file.error} className="mx-2 my-1" />
    );
  if (!contents) return <LoadingRow label={t("changes.diff.loading")} />;
  const path = review.absolute(entry.path),
    texts = contents.texts.kind === "text" ? contents.texts : null,
    { preview } = contents;
  if (options.richPreview && preview && preview.base64 !== failedPreview) {
    const source = `data:${preview.mimeType};base64,${preview.base64}`,
      onError = () => setFailedPreview(preview.base64);
    if (preview.mimeType.startsWith("image/"))
      return (
        <div className="flex justify-center px-3 py-2">
          <img
            src={source}
            alt={t("changes.diff.previewAlt", { path: entry.path })}
            className="max-h-112 max-w-full rounded-md object-contain"
            onError={onError}
          />
        </div>
      );
    if (preview.mimeType === "application/pdf")
      return (
        <div className="px-3 py-2">
          <object
            data={source}
            type="application/pdf"
            className="h-96 w-full rounded-md border border-border/50"
            onError={onError}
          >
            <Placeholder plain>{t("changes.diff.previewFailed")}</Placeholder>
          </object>
        </div>
      );
  }
  if (options.richPreview && texts?.after != null && /\.(?:md|mdx|markdown)$/i.test(path))
    return (
      // 审阅里的 Markdown 预览正文压到 12px，与 diff 同一密度
      <div className="px-3 py-2 [&>.markdown-view]:!text-xs">
        <Markdown trusted source={texts.after} cwd={path.replace(/[\\/][^\\/]*$/, "")} />
      </div>
    );
  return (
    <DiffContent
      path={path}
      leftPath={entry.oldPath ? review.absolute(entry.oldPath) : undefined}
      before={texts?.before ?? null}
      after={texts?.after ?? null}
      diff={contents.diff}
      ownerId={ownerId}
      scopeId={review.commentScope()}
      drafts={review.drafts}
      scroller={scroller}
      visible={visible}
      options={options}
      searchQuery={searchQuery}
    />
  );
});
