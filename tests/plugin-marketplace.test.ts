import { describe, expect, test, vi } from "vitest";

/** 官方市场的配置与索引经 Rust 宿主的核心插件 packs 取，这里桩掉它的方法。 */
const packs = vi.hoisted(() => ({ officialMarket: vi.fn() }));
vi.mock("@/services/rust/packs.rust", () => ({ ftaiPacks: packs }));

import {
  compareVersions,
  fetchMarketplaceCatalog,
  inferGitRepoUrl,
  MarketplaceError,
  normalizeMarketplaceCatalog,
} from "@/services/plugin-marketplace.service";
import { RustHostError } from "@/services/rust/rust-client";

describe("compareVersions 版本号比较", () => {
  test("版本号正常比较大小", () => {
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.1", "1.0.0")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.1")).toBe(-1);
    expect(compareVersions("1.2.0", "1.1.9")).toBe(1);
    expect(compareVersions("2.0.0", "1.99.99")).toBe(1);
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
  });

  test("能够正确处理带 v 前缀和预发布后缀的版本", () => {
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("V2.1.0", "v2.0.9")).toBe(1);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0-rc.1", "0.9.0")).toBe(1);
  });

  test("缺失或空版本号时安全回退", () => {
    expect(compareVersions("", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "")).toBe(1);
    expect(compareVersions("", "")).toBe(0);
  });
});

describe("inferGitRepoUrl 仓库地址推导", () => {
  test("正确从 GitCode / GitHub / GitLab raw 地址推导 Git 仓库地址", () => {
    expect(
      inferGitRepoUrl(
        "https://raw.gitcode.com/example-org/sample-registry/raw/main/.ftai-plugin/marketplace.json",
      ),
    ).toBe("https://gitcode.com/example-org/sample-registry.git");

    expect(
      inferGitRepoUrl(
        "https://raw.githubusercontent.com/example-org/sample-registry/main/.ftai-plugin/marketplace.json",
      ),
    ).toBe("https://github.com/example-org/sample-registry.git");

    expect(
      inferGitRepoUrl(
        "https://gitlab.com/example-org/sample-registry/-/raw/main/.ftai-plugin/marketplace.json",
      ),
    ).toBe("https://gitlab.com/example-org/sample-registry.git");
  });

  test("当输入对象中包含 repository 或 owner.url 时正常提取", () => {
    expect(
      inferGitRepoUrl({ repository: "https://gitcode.com/custom/repo.git" }),
    ).toBe("https://gitcode.com/custom/repo.git");

    expect(
      inferGitRepoUrl({ owner: { url: "https://gitcode.com/owner/repo.git" } }),
    ).toBe("https://gitcode.com/owner/repo.git");
  });

  test("无法推导时返回 undefined，绝无硬编码 fallback", () => {
    expect(inferGitRepoUrl(undefined)).toBeUndefined();
    expect(inferGitRepoUrl("")).toBeUndefined();
    expect(inferGitRepoUrl("https://example.com/custom-api/feed.json")).toBeUndefined();
    expect(inferGitRepoUrl({})).toBeUndefined();
  });
});

describe("normalizeMarketplaceCatalog 插件源智能解析", () => {
  test("解析独立 Git 仓库地址的插件", () => {
    const raw = {
      plugins: [
        {
          name: "standalone-plugin",
          source: "https://github.com/example/standalone-plugin.git",
          description: "Standalone",
        },
      ],
    };

    const catalog = normalizeMarketplaceCatalog(raw);
    expect(catalog.plugins).toHaveLength(1);
    expect(catalog.plugins[0]?.downloadType).toBe("git");
    expect(catalog.plugins[0]?.downloadUrl).toBe("https://github.com/example/standalone-plugin.git");
    expect(catalog.plugins[0]?.subpath).toBeUndefined();
  });

  test("解析 Monorepo 子目录插件并结合 sourceUrl 自动推导 subpath", () => {
    const raw = {
      plugins: [
        {
          name: "sample-plugin",
          source: "./plugins/sample-plugin",
          description: "Sample",
        },
      ],
    };

    const catalog = normalizeMarketplaceCatalog(
      raw,
      "https://raw.githubusercontent.com/example-org/sample-registry/main/.ftai-plugin/marketplace.json",
    );
    expect(catalog.plugins).toHaveLength(1);
    expect(catalog.plugins[0]?.downloadType).toBe("git");
    expect(catalog.plugins[0]?.downloadUrl).toBe("https://github.com/example-org/sample-registry.git");
    expect(catalog.plugins[0]?.subpath).toBe("plugins/sample-plugin");
  });

  test("解析对象形式的 source（如 Supabase）", () => {
    const raw = {
      plugins: [
        {
          name: "supabase",
          source: {
            source: "git",
            url: "https://github.com/supabase-community/supabase-plugin.git",
          },
          description: "Supabase",
        },
      ],
    };

    const catalog = normalizeMarketplaceCatalog(raw);
    expect(catalog.plugins).toHaveLength(1);
    expect(catalog.plugins[0]?.downloadType).toBe("git");
    expect(catalog.plugins[0]?.downloadUrl).toBe("https://github.com/supabase-community/supabase-plugin.git");
    expect(catalog.plugins[0]?.subpath).toBeUndefined();
  });

  test("索引地址无法推导仓库时回退到清单自身的 repository 字段", () => {
    const raw = {
      repository: "https://github.com/example-org/sample-registry.git",
      plugins: [
        {
          name: "sample-plugin",
          source: "./plugins/sample-plugin",
          description: "Sample",
        },
      ],
    };

    // 自建域名托管的索引无法从地址推导仓库，必须回退到清单声明，否则插件会被静默丢弃
    const catalog = normalizeMarketplaceCatalog(raw, "https://cdn.example.com/plugins/marketplace.json");
    expect(catalog.plugins).toHaveLength(1);
    expect(catalog.plugins[0]?.downloadType).toBe("git");
    expect(catalog.plugins[0]?.downloadUrl).toBe("https://github.com/example-org/sample-registry.git");
    expect(catalog.plugins[0]?.subpath).toBe("plugins/sample-plugin");
  });

  test("对象形态 source 未声明 url 时回退到市场仓库并保留子目录", () => {
    const raw = {
      plugins: [
        {
          name: "notion",
          source: { source: "git-subdir", path: "./plugins/notion" },
          description: "Notion",
        },
      ],
    };

    const catalog = normalizeMarketplaceCatalog(
      raw,
      "https://raw.githubusercontent.com/example-org/sample-registry/main/.ftai-plugin/marketplace.json",
    );
    expect(catalog.plugins).toHaveLength(1);
    expect(catalog.plugins[0]?.downloadType).toBe("git");
    expect(catalog.plugins[0]?.downloadUrl).toBe("https://github.com/example-org/sample-registry.git");
    expect(catalog.plugins[0]?.subpath).toBe("plugins/notion");
  });

  test("对象形态 source 同时声明 .git 地址与子目录时保留 subpath", () => {
    const raw = {
      plugins: [
        {
          name: "sample-plugin",
          source: {
            source: "git",
            url: "https://github.com/example-org/sample-registry.git",
            path: "plugins/sample-plugin",
          },
          description: "Sample",
        },
      ],
    };

    const catalog = normalizeMarketplaceCatalog(raw);
    expect(catalog.plugins).toHaveLength(1);
    expect(catalog.plugins[0]?.downloadUrl).toBe("https://github.com/example-org/sample-registry.git");
    expect(catalog.plugins[0]?.subpath).toBe("plugins/sample-plugin");
  });

  test("正确解析和规整化插件的 icon 属性", () => {
    const raw = {
      repository: "https://github.com/example-org/sample-registry.git",
      plugins: [
        {
          name: "p-https",
          source: "https://github.com/example/p-https.git",
          description: "Https icon",
          icon: "https://cdn.example.com/icons/sample.svg",
        },
        {
          name: "p-relative",
          source: "./plugins/p-relative",
          description: "Relative icon",
          icon: "assets/icons/sample.svg",
        },
        {
          name: "p-none",
          source: "https://github.com/example/p-none.git",
          description: "No icon",
        },
      ],
    };

    const catalogWithSource = normalizeMarketplaceCatalog(
      raw,
      "https://raw.githubusercontent.com/example-org/sample-registry/main/.ftai-plugin/marketplace.json",
    );
    expect(catalogWithSource.plugins[0]?.icon).toBe("https://cdn.example.com/icons/sample.svg");
    expect(catalogWithSource.plugins[1]?.icon).toBe(
      "https://raw.githubusercontent.com/example-org/sample-registry/main/assets/icons/sample.svg",
    );
    expect(catalogWithSource.plugins[2]?.icon).toBeUndefined();

    // 自建域名托管且无 repository 声明时，直接根据 sourceUrl 解析
    const rawNoRepo = {
      plugins: [
        {
          name: "p-relative",
          source: "https://example.com/plugin.git",
          description: "Relative icon",
          icon: "assets/icons/sample.svg",
        },
      ],
    };
    const catalogCdn = normalizeMarketplaceCatalog(rawNoRepo, "https://cdn.example.com/feed.json");
    expect(catalogCdn.plugins[0]?.icon).toBe("https://cdn.example.com/assets/icons/sample.svg");
  });

  test("author 同时兼容字符串与 { name } 对象写法", () => {
    const catalog = normalizeMarketplaceCatalog({
      plugins: [
        {
          name: "plain",
          source: "https://github.com/example-org/plain.git",
          description: "Plain",
          author: "FtAi Team",
        },
        {
          name: "structured",
          source: "https://github.com/example-org/structured.git",
          description: "Structured",
          author: { name: "Notion / Community" },
        },
        {
          name: "anonymous",
          source: "https://github.com/example-org/anonymous.git",
          description: "Anonymous",
          author: { url: "https://example.com" },
        },
      ],
    });

    expect(catalog.plugins.map((plugin) => plugin.author)).toEqual([
      "FtAi Team",
      "Notion / Community",
      undefined,
    ]);
  });

  test("从顶层 skills 数组与 mcpServers 对象推导扩展能力", () => {
    const catalog = normalizeMarketplaceCatalog({
      repository: "https://github.com/example-org/sample-registry.git",
      plugins: [
        {
          name: "notion",
          source: "./plugins/notion",
          description: "Notion",
          skills: ["skills/notion-workspace", "skills/notion-search"],
          mcpServers: {
            notion: { command: "npx", args: ["-y", "@modelcontextprotocol/server-notion"] },
          },
        },
      ],
    });

    expect(catalog.plugins).toHaveLength(1);
    expect(catalog.plugins[0]?.capabilities?.skills).toBe(2);
    expect(catalog.plugins[0]?.capabilities?.mcpServers).toBe(1);
    expect(catalog.plugins[0]?.capabilities?.mcpServerNames).toEqual(["notion"]);
  });

  test("capabilities 计数对象优先于顶层 skills / mcpServers", () => {
    const catalog = normalizeMarketplaceCatalog({
      repository: "https://github.com/example-org/sample-registry.git",
      plugins: [
        {
          name: "hybrid",
          source: "./plugins/hybrid",
          description: "Hybrid",
          skills: ["skills/legacy"],
          mcpServers: { legacy: {} },
          capabilities: {
            skills: 5,
            mcpServers: 3,
            apps: 1,
            hooks: 0,
            mcpServerNames: ["a", "b", "c"],
          },
        },
      ],
    });

    expect(catalog.plugins[0]?.capabilities).toEqual({
      skills: 5,
      mcpServers: 3,
      apps: 1,
      hooks: 0,
      mcpServerNames: ["a", "b", "c"],
    });
  });

  test("没有可解析 downloadUrl 时安全过滤该插件", () => {
    const raw = {
      plugins: [
        {
          name: "invalid-plugin",
          source: "./plugins/invalid", // 既无 sourceUrl 也无 repo，无法推导下载源
          description: "Invalid",
        },
      ],
    };

    const catalog = normalizeMarketplaceCatalog(raw);
    expect(catalog.plugins).toHaveLength(0);
  });
});

describe("fetchMarketplaceCatalog 经宿主取官方市场", () => {
  test("没有市场时为 null；有索引时按它的地址规范化", async () => {
    packs.officialMarket.mockResolvedValueOnce(null);
    await expect(fetchMarketplaceCatalog()).resolves.toBeNull();

    packs.officialMarket.mockResolvedValueOnce({
      url: "https://raw.githubusercontent.com/acme/market/main/index.json",
      index: { plugins: [{ name: "demo", version: "1.0.0", source: "./plugins/demo" }] },
    });
    const catalog = await fetchMarketplaceCatalog();
    expect(catalog?.plugins.map((plugin) => plugin.name)).toEqual(["demo"]);
    expect(catalog?.plugins[0]?.subpath).toBe("plugins/demo");
  });

  test("宿主的错误码映射为 MarketplaceError，排查信息取自 details；认不出的归为 fetch_failed", async () => {
    packs.officialMarket.mockRejectedValueOnce(new RustHostError("ftai-market/unavailable", "unavailable", { message: "HTTP 502" }));
    const error = await fetchMarketplaceCatalog().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(MarketplaceError);
    expect(error).toMatchObject({ code: "unavailable", message: "HTTP 502" });

    packs.officialMarket.mockRejectedValueOnce(new RustHostError("disconnected", "gone", {}));
    await expect(fetchMarketplaceCatalog()).rejects.toMatchObject({ code: "fetch_failed" });
  });
});
