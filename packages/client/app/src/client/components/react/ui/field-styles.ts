/**
 * 输入框、选择框触发器、多行输入框共用的字段外观，只此一份。
 *
 * 高度与按钮同档：md 32px（默认）、sm 28px。同一行里的字段和按钮选同一档就能对齐，调用处不再写 h-*。
 * 出错态由 aria-invalid 驱动，聚焦时也保持红框。
 */
export const FIELD =
  'w-full rounded-md border border-input bg-background text-sm focus-ring focus-visible:border-ring/70 aria-invalid:border-destructive focus-visible:aria-invalid:border-destructive placeholder:text-muted-foreground disabled:opacity-50'

export const FIELD_SIZE = { md: 'h-8 px-3', sm: 'h-7 px-2.5' } as const

export type FieldSize = keyof typeof FIELD_SIZE
