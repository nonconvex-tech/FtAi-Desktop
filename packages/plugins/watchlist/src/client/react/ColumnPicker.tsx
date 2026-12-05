import {
  IconButton,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  Tooltip,
} from "@ftai/plugin-sdk/app";
import { IconAdjustmentsHorizontal } from "@tabler/icons-react";
import {
  REQUIRED_LIST_COLUMN_IDS,
  type ListColumn,
} from "../lib/list-columns.ts";
import { useMessages } from "./context.tsx";

/** 列管理只负责显示/隐藏；代码与名称是固定必选列，顺序仍通过表头拖动调整。 */
export function ColumnPicker(props: {
  columns: readonly ListColumn[];
  hidden: ReadonlySet<string>;
  onToggle(id: string, visible: boolean): void;
}) {
  const { t } = useMessages();
  return (
    <DropdownMenu>
      <Tooltip content={t("columns.manage")} side="bottom">
        <DropdownMenuTrigger asChild>
          <IconButton
            size="sm"
            variant="ghost"
            label={t("columns.manage")}
            icon={<IconAdjustmentsHorizontal aria-hidden="true" />}
          />
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end">
        {props.columns.map((column) => {
          const required = (REQUIRED_LIST_COLUMN_IDS as readonly string[]).includes(column.id);
          return (
            <DropdownMenuCheckboxItem
              key={column.id}
              checked={!props.hidden.has(column.id)}
              disabled={required}
              // 可以连续勾选几列，选完菜单不关
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(visible) => props.onToggle(column.id, visible)}
            >
              {t(column.labelKey)}
            </DropdownMenuCheckboxItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
