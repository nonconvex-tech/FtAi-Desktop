import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@ftai/plugin-sdk/app";
import { IconAdjustmentsHorizontal, IconCheck } from "@tabler/icons-react";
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
    <Tooltip>
      <DropdownMenu>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("columns.manage")}
            >
              <IconAdjustmentsHorizontal aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          {props.columns.map((column) => {
            const required = (REQUIRED_LIST_COLUMN_IDS as readonly string[]).includes(column.id);
            const visible = !props.hidden.has(column.id);
            return (
              <DropdownMenuItem
                key={column.id}
                role="menuitemcheckbox"
                aria-checked={visible}
                disabled={required}
                className="pl-8"
                onSelect={(event) => {
                  event.preventDefault();
                  if (!required) props.onToggle(column.id, !visible);
                }}
              >
                <span className="absolute left-2 flex size-3.5 items-center justify-center">
                  {visible && <IconCheck className="size-4" aria-hidden="true" />}
                </span>
                <span className="truncate">{t(column.labelKey)}</span>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <TooltipContent side="bottom">{t("columns.manage")}</TooltipContent>
    </Tooltip>
  );
}
