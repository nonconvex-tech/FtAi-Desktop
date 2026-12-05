import { useState } from "react";
import { IconBuilding, IconCheck, IconUser } from "@tabler/icons-react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import type { LoginSubject } from "@/lib/login-subject";
import { cn } from "@ftai/design-system";

/**
 * 登录主体单选列表，登录流程的选择页与「切换组织」弹窗共用。
 * 列表本身不限高：选择页撑满可用区域，弹窗经 className 自行限高。
 * 行用原生 button 而非 Button：Button 的胶囊外观、字重与 [&_svg]:size-4 会改掉行样式与勾号尺寸。
 */
export function LoginSubjects({
  subjects,
  selected,
  onSelect,
  busy,
  activeLabel,
  className,
}: {
  subjects: LoginSubject[];
  selected: string | null;
  onSelect(id: string): void;
  busy: boolean;
  activeLabel: string;
  className?: string;
}) {
  const { t } = useCoreMessages(),
    [failed, setFailed] = useState(new Set<string>());
  return (
    // 负外边距让底色向两侧延伸，行内文字仍与容器标题对齐在同一条左基准线。
    <div
      className={cn("-mx-2 min-h-0 overflow-y-auto", className)}
      role="radiogroup"
      aria-label={t("selectSubject.title")}
    >
      {subjects.map((subject, index) => (
        <button
          key={subject.id}
          type="button"
          role="radio"
          aria-checked={selected === subject.id}
          disabled={busy}
          // 单选组的键盘约定：只有选中项进 Tab 序列，方向键切换选中与焦点。
          tabIndex={
            selected === subject.id || (!selected && index === 0) ? 0 : -1
          }
          className={`flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left soft-ring focus-visible:soft-ring-active disabled:opacity-50 ${selected === subject.id ? "bg-accent" : "hover:bg-accent/60"}`}
          onClick={() => onSelect(subject.id)}
          onKeyDown={(event) => {
            if (
              !["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(
                event.key,
              )
            )
              return;
            event.preventDefault();
            const next =
              (index +
                (event.key === "ArrowDown" || event.key === "ArrowRight"
                  ? 1
                  : -1) +
                subjects.length) %
              subjects.length;
            onSelect(subjects[next].id);
            (
              event.currentTarget.parentElement?.children[next] as HTMLElement
            )?.focus();
          }}
        >
          <span
            className={`flex size-8 shrink-0 items-center justify-center overflow-hidden bg-primary/10 text-link ${subject.kind === "company" ? "rounded-md" : "rounded-full"}`}
          >
            {subject.avatar && !failed.has(subject.avatar) ? (
              <img
                src={subject.avatar}
                alt=""
                className="size-full object-cover"
                onError={() =>
                  setFailed(
                    (previous) => new Set([...previous, subject.avatar!]),
                  )
                }
              />
            ) : subject.kind === "company" ? (
              <IconBuilding className="size-4" />
            ) : (
              <IconUser className="size-4" />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="min-w-0 truncate text-sm font-medium text-foreground">
                {subject.name}
              </span>
              {subject.planLabel && (
                <span
                  className={`plan-badge plan-badge-${subject.planVariant ?? "free"}`}
                >
                  {subject.planLabel}
                </span>
              )}
            </span>
            <span className="block text-xs text-muted-foreground">
              {t(
                subject.kind === "company"
                  ? "selectSubject.company"
                  : "selectSubject.personal",
              )}
            </span>
          </span>
          {subject.active && (
            <span className="shrink-0 text-2xs text-muted-foreground">
              {t(activeLabel)}
            </span>
          )}
          <span
            aria-hidden
            className={`flex size-4 shrink-0 items-center justify-center rounded-full border ${selected === subject.id ? "border-primary bg-primary text-primary-foreground" : "border-input"}`}
          >
            {selected === subject.id && <IconCheck className="size-3" />}
          </span>
        </button>
      ))}
    </div>
  );
}
