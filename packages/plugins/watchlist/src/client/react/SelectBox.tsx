import { Checkbox } from "@ftai/plugin-sdk/app";

/** 批量选择的勾选框：点击不冒泡到行，免得行点击再切一次。批量管理与「管理分组」共用。 */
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
    <span className="flex shrink-0" onClick={(event) => event.stopPropagation()}>
      <Checkbox
        aria-label={label}
        checked={checked}
        {...(disabled !== undefined ? { disabled } : {})}
        onCheckedChange={onChange}
      />
    </span>
  );
}
