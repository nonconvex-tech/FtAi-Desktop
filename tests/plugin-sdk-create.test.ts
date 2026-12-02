import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPlugin } from "../packages/plugin-sdk/src/create.ts";

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ftai-create-plugin-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("createPlugin", () => {
  it("包名、插件 id 不合法或目标目录非空时拒绝，不写文件", () => {
    const root = tempRoot();
    expect(() => createPlugin({ targetDir: join(root, "a"), packageName: "Bad" })).toThrow("包名不合法");
    expect(() => createPlugin({ targetDir: join(root, "b"), packageName: "@acme/x", id: "x_y" })).toThrow("插件 id 不合法");
    expect(() => createPlugin({ targetDir: join(root, "c"), packageName: "@acme/9lives" })).toThrow("插件 id 不合法");

    const occupied = join(root, "occupied");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "keep.txt"), "");
    expect(() => createPlugin({ targetDir: occupied, packageName: "@acme/x" })).toThrow("目标目录不为空");
    expect(readdirSync(root).sort()).toEqual(["occupied"]);
    expect(readdirSync(occupied)).toEqual(["keep.txt"]);
  });
});
