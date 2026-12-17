import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * 守卫：内置技能 plugin-dev 带的插件文档副本与真源 docs/plugins/ 一致。不一致时运行
 * `node scripts/dev/sync-plugin-dev-docs.mjs` 同步，不要手改副本。
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const source = join(root, "docs", "plugins");
const copy = join(root, "apps", "rust-host", "builtin", "skills", "plugin-dev", "references", "docs");

function files(dir: string): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else found.set(relative(dir, path).replaceAll("\\", "/"), readFileSync(path, "utf8"));
    }
  };
  walk(dir);
  return found;
}

it("plugin-dev 技能的文档副本与 docs/plugins 一致", () => {
  const expected = files(source);
  const actual = files(copy);
  const stale = [...new Set([...expected.keys(), ...actual.keys()])]
    .filter((path) => expected.get(path) !== actual.get(path))
    .sort();
  expect(stale, "run `node scripts/dev/sync-plugin-dev-docs.mjs`").toEqual([]);
});
