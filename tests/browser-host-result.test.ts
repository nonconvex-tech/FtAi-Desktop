/**
 * 测试辅助里的结果整理（helpers/browser-host-result.ts）与 Rust 宿主逐字一致：跑同一份 results-0.12.jsonl，Rust 一侧见
 * apps/rust-host/plugins/browser/tests/result.rs。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { browserToolResult } from "./helpers/browser-host-result";

const NONCE = "0123456789abcdef0123456789abcdef";
const cases = readFileSync(join(import.meta.dirname, "../apps/rust-host/plugins/browser/tests/results-0.12.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as { outcome: Parameters<typeof browserToolResult>[0]; result: unknown });

test.each(cases)("$outcome.kind 的结果与 Rust 宿主一致", ({ outcome, result }) => {
  expect(browserToolResult(outcome, () => NONCE)).toEqual(result);
});
