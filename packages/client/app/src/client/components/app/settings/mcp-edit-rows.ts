/**
 * MCP 编辑页的键值行。环境变量与请求头的值只写不读（宿主只给名字），已存的行记下原来的名字 `stored`：
 * 名字没改、值留空时保留已存的值（提交 null，由宿主换成已存的值），填了就替换，删掉这一行就删除。
 */
export type PairRow = { key: string; value: string; stored?: string };

/** 已存的环境变量或请求头：只有名字，值留空。 */
export function storedRows(value: Record<string, null> | undefined): PairRow[] {
  return Object.keys(value ?? {}).map((key) => ({ key, value: "", stored: key }));
}

/** 这一行提交时保留已存的值：是已存的行、名字没改、值没填。 */
export function keepsStoredValue(row: PairRow): boolean {
  return row.stored !== undefined && row.stored === row.key.trim() && row.value === "";
}

/** 环境变量与请求头的提交值：名字为空的行跳过，保留已存值的行给 null；一行都没有时为 undefined。 */
export function secretRowsToRecord(rows: readonly PairRow[]): Record<string, string | null> | undefined {
  const record: Record<string, string | null> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    record[key] = keepsStoredValue(row) ? null : row.value;
  }
  return Object.keys(record).length ? record : undefined;
}
