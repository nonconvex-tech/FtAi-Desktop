import { useState } from "react";
import { IconBuilding, IconUser } from "@tabler/icons-react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import type { LoginSubject } from "@/lib/login-subject";
import { cn } from "@/lib/utils";
import { RadioGroup, RadioGroupItem } from "../ui/RadioGroup";

/**
 * 登录主体单选列表，登录流程的选择页与「切换组织」弹窗共用。
 * 列表本身不限高：选择页撑满可用区域，弹窗经 className 自行限高。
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
    // 键盘约定（只有选中项进 Tab 序列，方向键切换选中与焦点）由 RadioGroup 提供。
    <RadioGroup
      className={cn("-mx-2 min-h-0 overflow-y-auto", className)}
      aria-label={t("selectSubject.title")}
      value={selected ?? ""}
      disabled={busy}
      onValueChange={onSelect}
    >
      {subjects.map((subject) => (
        <RadioGroupItem key={subject.id} value={subject.id} className="items-center">
          <span className="flex items-center gap-2.5">
            <span
              className={`flex size-8 shrink-0 items-center justify-center overflow-hidden bg-primary/10 text-primary ${subject.kind === "company" ? "rounded-md" : "rounded-full"}`}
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
              <span className="shrink-0 text-xs text-muted-foreground">
                {t(activeLabel)}
              </span>
            )}
          </span>
        </RadioGroupItem>
      ))}
    </RadioGroup>
  );
}
