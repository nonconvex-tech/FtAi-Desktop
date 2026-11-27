import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 文档体系完整性门禁：
 * 1. `docs/README.md` 必须 100% 覆盖 `docs/` 下全部公开文档，防止孤儿文档；
 * 2. `docs/` 下所有相对链接与 `#anchor` 必须指向真实存在的文件与标题；
 * 3. 全仓源码、测试、配置与文档中引用的本仓 `docs/*.md` 路径必须真实存在，阻断未入库本地草稿变成幽灵依赖。
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DOCS_DIR = join(ROOT, "docs");

const TEXT_EXTENSIONS = new Set([
  ".md", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".rs", ".toml", ".json", ".yml", ".yaml", ".sh", ".nsh", ".css", ".html",
]);

function walkMarkdown(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkMarkdown(full));
    } else if (entry.endsWith(".md")) {
      results.push(full);
    }
  }
  return results.sort();
}

/** 剥离 fenced code block，避免把示例代码里的 `[a](b)` 当成真实链接或标题。 */
function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "");
}

/** 提取 Markdown 标题锚点（同时兼容 GitHub 与 VitePress 规则：支持显式 `{#id}`、点号转连字符、数字开头补 `_` 等）。 */
function extractAnchors(markdown: string): Set<string> {
  const cleaned = stripFencedCodeBlocks(markdown);
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  const addSlug = (slug: string) => {
    if (!slug) return;
    const seen = counts.get(slug) ?? 0;
    counts.set(slug, seen + 1);
    anchors.add(seen === 0 ? slug : `${slug}-${seen}`);
  };
  for (const line of cleaned.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    let heading = match[1]!;
    // VitePress 显式自定义锚点 `{#custom-id}`
    const explicit = /\s*\{#([^}\s]+)\}\s*$/.exec(heading);
    if (explicit) {
      anchors.add(explicit[1]!.toLowerCase());
      heading = heading.slice(0, explicit.index);
    }
    const raw = heading
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .trim()
      .toLowerCase();
    // GitHub 风格锚点
    const ghBase = raw
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .replace(/\s+/g, "-");
    addSlug(ghBase);
    // VitePress 风格锚点（点号等分隔符转连字符、保留中文顿号、数字开头补下划线）
    const vpBase = raw
      .replace(/[./]+/g, "-")
      .replace(/[^\p{L}\p{N}\s\-、]/gu, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    if (vpBase) {
      anchors.add(vpBase);
      if (/^\d/.test(vpBase)) anchors.add(`_${vpBase}`);
    }
  }
  return anchors;
}

/** 从 Markdown 正文提取相对路径链接目标（跳过 URL 协议与纯图片/外部链接）。 */
function extractMarkdownLinks(markdown: string): Array<{ target: string; line: number }> {
  const links: Array<{ target: string; line: number }> = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    // 去掉行内代码后再匹配 Markdown 链接
    const withoutInlineCode = line.replace(/`[^`]*`/g, "");
    for (const match of withoutInlineCode.matchAll(/(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1]!;
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue;
      links.push({ target, line: i + 1 });
    }
  }
  return links;
}

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".rs", ".css"]);

function isCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
}

describe("文档体系完整性", () => {
  it("docs/README.md 覆盖全部公开文档且不存在历史内部规格目录", () => {
    for (const legacyDir of ["archive", "features", "specs", "rust-host"]) {
      expect(existsSync(join(DOCS_DIR, legacyDir))).toBe(false);
    }

    const allDocs = walkMarkdown(DOCS_DIR).map((abs) => relative(DOCS_DIR, abs).replaceAll("\\", "/"));
    const rootReadme = readFileSync(join(DOCS_DIR, "README.md"), "utf8");

    const unindexed: string[] = [];
    for (const rel of allDocs) {
      if (rel === "README.md") continue;
      if (!rootReadme.includes(`(${rel})`)) {
        unindexed.push(`docs/README.md 漏列 ${rel}`);
      }
    }
    expect(unindexed).toEqual([]);
  });

  it("docs/ 内全部相对链接与锚点有效", () => {
    const allDocs = walkMarkdown(DOCS_DIR);
    const anchorCache = new Map<string, Set<string>>();
    const anchorsOf = (file: string): Set<string> => {
      let cached = anchorCache.get(file);
      if (!cached) {
        cached = extractAnchors(readFileSync(file, "utf8"));
        anchorCache.set(file, cached);
      }
      return cached;
    };

    const broken: string[] = [];
    for (const file of allDocs) {
      const content = readFileSync(file, "utf8");
      const relSource = relative(ROOT, file).replaceAll("\\", "/");
      for (const { target, line } of extractMarkdownLinks(content)) {
        const [rawPath = "", rawHash] = target.split("#");
        const targetFile = rawPath === "" ? file : resolve(dirname(file), decodeURIComponent(rawPath));
        if (!existsSync(targetFile)) {
          broken.push(`${relSource}:${line} -> 路径不存在: ${target}`);
          continue;
        }
        if (rawHash && statSync(targetFile).isFile() && targetFile.endsWith(".md")) {
          const decodedHash = decodeURIComponent(rawHash).toLowerCase();
          if (!anchorsOf(targetFile).has(decodedHash)) {
            broken.push(`${relSource}:${line} -> 锚点不存在: ${target}`);
          }
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("全仓代码、测试与文档引用的本仓 docs/*.md 路径均真实存在", () => {
    const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
      .split(/\r?\n/)
      .filter(Boolean);
    const untrackedInTestsAndDocs = walkMarkdown(DOCS_DIR).map((abs) => relative(ROOT, abs).replaceAll("\\", "/"));
    const candidates = new Set([...tracked, ...untrackedInTestsAndDocs]);

    const missing: string[] = [];
    // 匹配独立出现的本仓 docs/.../*.md 路径（排除带仓库/路径前缀如 user-service/docs/、/docs/）
    const refPattern = /(?<![A-Za-z0-9_./-])docs\/[A-Za-z0-9_.\-/\u4e00-\u9fff]+\.md\b/g;

    for (const rel of candidates) {
      if (rel === "pnpm-lock.yaml" || rel === "tests/docs-integrity.test.ts") continue;
      if (!TEXT_EXTENSIONS.has(extname(rel)) && rel !== "AGENTS.md" && rel !== "README.md") continue;
      const full = join(ROOT, rel);
      if (!existsSync(full) || !statSync(full).isFile()) continue;

      const ext = extname(rel);
      const codeOnlyComments = CODE_EXTENSIONS.has(ext);
      const text = readFileSync(full, "utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        // 源码文件只校验注释行（排除数据源包/文件索引测试夹具里的虚拟字符串如 "docs/kline.md"）
        if (codeOnlyComments && !isCommentLine(line)) continue;
        for (const match of line.matchAll(refPattern)) {
          const refPath = match[0]!;
          if (!existsSync(join(ROOT, refPath))) {
            missing.push(`${rel}:${i + 1} -> ${refPath}`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
