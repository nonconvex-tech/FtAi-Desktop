import { IconCheck } from "@tabler/icons-react";

/** 批量选择的勾选框：沿用反馈表单的原生 checkbox 外观（见 UI-STYLE-GUIDE），点击不冒泡到行，免得行点击再切一次。批量管理与「管理分组」共用。 */
export function SelectBox({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange(): void;
}) {
  return (
    <span
      className={`relative flex size-4 shrink-0 items-center justify-center ${disabled ? "opacity-50" : ""}`}
    >
      <input
        type="checkbox"
        aria-label={label}
        className="absolute inset-0 size-4 appearance-none rounded-sm border border-input bg-background checked:border-primary checked:bg-primary soft-ring focus-visible:soft-ring-active disabled:cursor-not-allowed"
        checked={checked}
        disabled={disabled}
        onClick={(event) => event.stopPropagation()}
        onChange={onChange}
      />
      {checked && (
        <IconCheck
          aria-hidden="true"
          className="pointer-events-none relative size-3.5 text-primary-foreground"
        />
      )}
    </span>
  );
}
