import { forwardRef, type HTMLAttributes } from "react";
import { cn } from "@ftai/design-system";

function splitPath(path: string) {
  const normalized = path.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return { directory: "", fileName: normalized };
  return {
    directory: normalized.slice(0, slash + 1),
    fileName: normalized.slice(slash + 1) || normalized,
  };
}

// 目录弱、文件名强；rtl 让省略号落在左侧，
// 内层强制 ltr 防止路径字符被 bidi 重排；空间不足时目录先压缩，文件名最后才省略。
const head = "min-w-0 truncate [direction:rtl] text-left";
const headText = "[direction:ltr] [unicode-bidi:bidi-override]";
const directory = "text-[color-mix(in_oklch,var(--muted-foreground)_65%,transparent)]";

/** 文件路径标签；`path` 可含改名的「旧 → 新」，tone="inherit" 时两段与行文本同色。 */
export const FilePathLabel = forwardRef<
  HTMLSpanElement,
  HTMLAttributes<HTMLSpanElement> & { path: string; tone?: "split" | "inherit" }
>(function FilePathLabel({ path, tone = "split", className, ...props }, ref) {
  const inherit = tone === "inherit";
  return (
    <span
      {...props}
      ref={ref}
      aria-label={path}
      className={cn("inline-flex min-w-0 max-w-full items-baseline", className)}
    >
      {path.split(" → ").map(splitPath).map((part, index) => (
        <span key={`${index}:${part.directory}:${part.fileName}`} className="contents">
          {index > 0 && (
            <span className={cn("shrink-0 whitespace-pre", !inherit && directory)}>
              {" → "}
            </span>
          )}
          {part.directory && (
            <span className={cn(head, "shrink-[9999]", !inherit && directory)}>
              <span className={headText}>{part.directory}</span>
            </span>
          )}
          <span className={cn(head, !inherit && "text-foreground")}>
            <span className={headText}>{part.fileName}</span>
          </span>
        </span>
      ))}
    </span>
  );
});
