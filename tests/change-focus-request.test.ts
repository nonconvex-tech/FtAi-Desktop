import { test, expect } from "vitest";
import { focusPathForRequest } from "@/components/app/changes/change-focus-request.ts";

test("定位请求等待目标文件出现后只消费一次", () => {
  expect(focusPathForRequest(1, undefined, "notes.txt", [])).toBe(undefined);
  expect(focusPathForRequest(1, undefined, "notes.txt", ["hello.txt", "notes.txt"])).toBe("notes.txt");
  expect(focusPathForRequest(1, 1, "notes.txt", ["hello.txt", "notes.txt"])).toBe(undefined);
});

test("新的请求仍可重新定位同一文件", () => {
  expect(focusPathForRequest(2, 1, "notes.txt", ["hello.txt", "notes.txt"])).toBe("notes.txt");
});
