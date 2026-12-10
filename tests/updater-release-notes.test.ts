import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import { extractReleaseNotes, loadBundledReleaseNotes } from "../scripts/lib/changelog.mjs";

const changelog = `# 更新日志 / Changelog

说明性前言，不属于任何版本小节。

## 0.3.0 - 2026-08-01

### zh-CN

- 新增甲功能。

### en-US

- Added feature A.

## 0.2.5 - 2026-07-25

### zh-CN

- 修复乙问题。

## 0.2.4 - 2026-07-20

### zh-CN

- 旧版本内容。
`;

test("抽取指定版本的双语说明，不串入相邻版本", () => {
  const notes = extractReleaseNotes(changelog, "0.3.0");
  expect(notes).toStrictEqual({
    "zh-CN": "- 新增甲功能。",
    "en-US": "- Added feature A.",
  });
});

test("版本号允许带前导 v", () => {
  expect(extractReleaseNotes(changelog, "v0.2.5")).toStrictEqual({ "zh-CN": "- 修复乙问题。" });
});

test("仅有兜底语言时抽取成功", () => {
  const notes = extractReleaseNotes(changelog, "0.2.5");
  expect(notes["en-US"]).toBe(undefined);
  expect(notes["zh-CN"]).toBe("- 修复乙问题。");
});

test("兜底语言缺失时报错", () => {
  const withoutFallback = `## 1.0.0 - 2026-01-01

### en-US

- English only.
`;
  expect(() => extractReleaseNotes(withoutFallback, "1.0.0")).toThrow(/zh-CN/);
});

test("兜底语言小节为空时报错", () => {
  const emptyFallback = `## 1.0.0 - 2026-01-01

### zh-CN

### en-US

- English only.
`;
  expect(() => extractReleaseNotes(emptyFallback, "1.0.0")).toThrow(/zh-CN/);
});

test("不支持的语言小节被拒绝", () => {
  const unsupported = `## 1.0.0 - 2026-01-01

### zh-CN

- 中文。

### ja-JP

- 日本語。
`;
  expect(() => extractReleaseNotes(unsupported, "1.0.0")).toThrow(/ja-JP/);
});

test("默认过滤行尾 internal 标记的条目", () => {
  const withInternal = `## 1.0.0 - 2026-01-01

### zh-CN

- 对外功能。
- 内部功能。 <!-- internal -->

### en-US

- Public feature.
- Internal feature. <!-- internal -->
`;
  expect(extractReleaseNotes(withInternal, "1.0.0")).toStrictEqual({
    "zh-CN": "- 对外功能。",
    "en-US": "- Public feature.",
  });
});

test("includeInternal 时保留内部条目并去掉标记", () => {
  const withInternal = `## 1.0.0 - 2026-01-01

### zh-CN

- 对外功能。
- 内部功能。 <!-- internal -->

### en-US

- Public feature.
- Internal feature. <!-- internal -->
`;
  expect(extractReleaseNotes(withInternal, "1.0.0", { includeInternal: true })).toStrictEqual({
    "zh-CN": "- 对外功能。\n- 内部功能。",
    "en-US": "- Public feature.\n- Internal feature.",
  });
});

test("loadBundledReleaseNotes 抽取指定版本的对外与内部说明，缺文件或缺版本时返回 null", () => {
  const dir = mkdtempSync(join(tmpdir(), "ftai-changelog-test-"));
  try {
    const file = join(dir, "CHANGELOG.md");
    writeFileSync(
      file,
      `## 0.16.1 - 2026-12-10

### zh-CN

- 对外改动。
- 内部改动。 <!-- internal -->

### en-US

- Public change.
- Internal change. <!-- internal -->
`,
    );
    expect(loadBundledReleaseNotes(file, "0.16.1")).toStrictEqual({
      notesLocalized: { "zh-CN": "- 对外改动。", "en-US": "- Public change." },
      notesLocalizedInternal: {
        "zh-CN": "- 对外改动。\n- 内部改动。",
        "en-US": "- Public change.\n- Internal change.",
      },
    });
    expect(loadBundledReleaseNotes(file, "0.99.0")).toBeNull();
    expect(loadBundledReleaseNotes(join(dir, "missing.md"), "0.16.1")).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
