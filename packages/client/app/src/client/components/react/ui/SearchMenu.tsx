import { useState } from "react";
import { IconCheck, IconChevronDown, IconSearch } from "@tabler/icons-react";
import { Button } from "@ftai/design-system";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./DropdownMenu";

/** 列表选择沿用菜单的键盘/焦点管理；搜索输入只拦文本键，方向键交给可见候选。 */
export function SearchMenu({
  label,
  searchLabel,
  empty,
  value,
  options,
  onSelect,
  disabled = false,
}: {
  label: string;
  searchLabel: string;
  empty: string;
  value?: string;
  options: readonly { value: string; label: string; description?: string }[];
  onSelect(value: string): void;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const filtered = options.filter((option) =>
    (option.label + " " + (option.description ?? ""))
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) setQuery("");
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="md"
          disabled={disabled}
          className="min-w-0 justify-between"
          aria-label={label}
        >
          <span className="truncate">
            {options.find((option) => option.value === value)?.label ?? label}
          </span>
          <IconChevronDown className="size-3.5 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-56 max-w-sm"
        data-search-menu
      >
        <div className="flex items-center gap-2 px-2 py-1">
          <IconSearch className="size-3.5 text-muted-foreground" />
          <input
            autoFocus
            value={query}
            aria-label={searchLabel}
            placeholder={searchLabel}
            className="min-w-0 flex-1 bg-transparent text-sm outline-none"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const items = [
                  ...(event.currentTarget
                    .closest("[data-search-menu]")
                    ?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []),
                ];
                (event.key === "ArrowDown" ? items[0] : items[items.length - 1])?.focus();
              } else if (
                event.key.length === 1 ||
                event.key === "Backspace" ||
                event.key === "Delete"
              )
                event.stopPropagation();
            }}
          />
        </div>
        <div className="max-h-64 overflow-y-auto">
          {filtered.length ? (
            filtered.map((option) => (
              <DropdownMenuItem
                key={option.value}
                onSelect={() => onSelect(option.value)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{option.label}</span>
                  {option.description && (
                    <span className="block truncate text-2xs text-muted-foreground">
                      {option.description}
                    </span>
                  )}
                </span>
                {value === option.value && (
                  <IconCheck className="size-3.5 shrink-0" />
                )}
              </DropdownMenuItem>
            ))
          ) : (
            <p className="p-3 text-center text-xs text-muted-foreground">
              {empty}
            </p>
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
