import { expect, test } from "vitest";
import { secretRowsToRecord, storedRows } from "@/components/app/settings/mcp-edit-rows.ts";

// 环境变量与请求头的值只写不读：已存的值不回到界面，提交时 null 表示保留
test("已存的行名字没改、值留空时保留，填了替换，改名或新加的按填的值，空名字跳过", () => {
  const rows = storedRows({ API_KEY: null, REGION: null, OLD: null });
  expect(rows).toEqual([
    { key: "API_KEY", value: "", stored: "API_KEY" },
    { key: "REGION", value: "", stored: "REGION" },
    { key: "OLD", value: "", stored: "OLD" },
  ]);
  rows[1]!.value = "us";
  rows[2]!.key = " RENAMED ";
  rows.push({ key: "NEW", value: "" }, { key: "  ", value: "x" });

  expect(secretRowsToRecord(rows)).toEqual({ API_KEY: null, REGION: "us", RENAMED: "", NEW: "" });
  expect(secretRowsToRecord([])).toBeUndefined();
  expect(storedRows(undefined)).toEqual([]);
});
