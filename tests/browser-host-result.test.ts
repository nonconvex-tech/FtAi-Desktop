/**
 * 测试辅助里的结果整理（helpers/browser-host-result.ts）与 Rust 宿主逐字一致：跑同两份样例，Rust 一侧见
 * apps/rust-host/plugins/browser/tests/result.rs。
 *
 * - results-0.12.jsonl：用 0.12 构建产物跑出来的输入与输出。
 * - results-since-0.12.jsonl：0.12 之后新增的整理规则，按规则手写（如页面结果的 fields 在边界外另起一段）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { browserToolResult } from "./helpers/browser-host-result";

const NONCE = "0123456789abcdef0123456789abcdef";
const casesOf = (file: string) => readFileSync(join(import.meta.dirname, "../apps/rust-host/plugins/browser/tests", file), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as { outcome: Parameters<typeof browserToolResult>[0]; result: unknown });

describe("0.12 的样例", () => {
  test.each(casesOf("results-0.12.jsonl"))("$outcome.kind 的结果与 Rust 宿主一致", ({ outcome, result }) => {
    expect(browserToolResult(outcome, () => NONCE)).toEqual(result);
  });
});

describe("0.12 之后新增的规则", () => {
  test.each(casesOf("results-since-0.12.jsonl"))("$outcome.kind（fields: $outcome.fields）的结果与 Rust 宿主一致", ({ outcome, result }) => {
    expect(browserToolResult(outcome, () => NONCE)).toEqual(result);
  });
});
