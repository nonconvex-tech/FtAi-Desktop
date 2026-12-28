#!/usr/bin/env node
/**
 * 生成「开源许可」页所需的第三方依赖声明文本。
 *
 * 为什么要有这个脚本：许可页按参考实现（Codex 的「打开源许可证」）的形态重做后，
 * 内容变成「随包发布的依赖清单 + 它们的许可原文」，这份清单只能由依赖树推导——
 * 手写必然漏项，漏掉的正是 MIT/BSD 那类要求署名分发的依赖。因此依赖变化后重跑本
 * 脚本，把产物一并提交。
 *
 * 数据源用 `pnpm licenses list --json --prod` 而不是自己遍历 node_modules：
 * pnpm 已经解析过 workspace 协议与 peer 变体，自行遍历会把同一个包的不同 peer 副本
 * 重复计入，也会漏掉被提升的依赖。只统计 --prod：开发依赖不进分发包，写进声明里
 * 反而是错的（它会让用户以为安装包里含 pow-* 这类只在开发期存在的东西）。
 *
 * 统计范围是随包分发的三部分：根包的依赖（渲染进程与主进程打包时内联进产物）；宿主运行时
 * （`pnpm deploy` 部署的 Rust 宿主 TS 插件运行时 @ftai/plugin-runtime 与它经 dependencies 引用的 workspace 包，加上页面启动壳
 * @ftai/client-shell 的产物，见 prepare-host-runtime.mjs）；
 * 以及这些包里界面一半的产物内联的第三方包。后者在插件的 devDependencies 里（只在构建时用，不装进宿主运行时），
 * 以构建预设记下的 `lib/client.packages.json` 为准（见 packages/plugin-sdk/src/vite.ts），没打进产物的开发依赖不算。
 * 不在 workspace 根上不加筛选地统计：那会把插件 SDK 的构建工具、浏览器扩展等不随包分发的项目也算进来。
 * 原生模块的预编译包按平台安装，清单里是生成这台机器的平台变体（如 *-darwin-arm64），其他平台的包
 * 带的是同名包的对应平台版本，许可相同。
 *
 * 不经 npm、随包分发的两样另外列在后面：
 * - officecli（scripts/prepare-officecli.*）：上游 v<版本> 标签下的 LICENSE、NOTICE 与 THIRD-PARTY-NOTICES.txt
 *   存在 scripts/licenses/officecli/，版本记在同目录的 VERSION。升级 officecli 时一并换掉，版本对不上时本脚本报错。
 * - Rust 产物（见 SHIPPED_CRATES）：Rust 宿主 ftai-rust-host 与命令行工具 ftai（apps/rust-host），以及 macOS 的 Chrome 原生消息宿主
 *   ftai-browser-host（apps/browser-host）。按 cargo metadata 列出编进去的 crate，不含我们自己的 crate
 *   与过程宏（只在编译时运行，连同只被它们用到的依赖），许可原文取自 cargo 缓存。
 *
 * LGPL 的包（libvips 等）还要附上 LGPL 与它所依据的 GPL 的全文（scripts/licenses/，取自 gnu.org，放在文末）
 * 和源码地址；这类包不带许可文件时，附上 README 里的 Licensing 一节（各组件的许可）。MPL、EPL 的包同样给出源码地址。
 *
 * 发布包里不带许可文件的，许可原文取自上游仓库，存在 scripts/licenses/repositories/（见 REPOSITORY_LICENSES）。
 * 源码派生进本仓库、不是依赖的上游项目（仓库根 NOTICE 的「Third-Party Source Code」），许可与 NOTICE 原文存在
 * scripts/licenses/derived/，同样列进来（见 DERIVED_SOURCES），安装包的「开源许可」页因此带上它们的署名。
 *
 * 输出保持确定性：按包名、版本排序，许可文件按固定的候选优先级挑选，因此依赖没变时
 * 重复运行不会产生 diff。
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const outputPath = join(root, "packages", "client", "app", "src", "client", "assets", "licenses", "third-party-notices.txt");
const vendoredLicenses = join(root, "scripts", "licenses");

const NOTICES_HEADER =
  "THE FOLLOWING SETS FORTH ATTRIBUTION NOTICES FOR THIRD PARTY SOFTWARE " +
  "THAT MAY BE CONTAINED IN PORTIONS OF THIS PRODUCT.";

/**
 * 许可文件的候选优先级：同目录下同时存在 LICENSE 与 NOTICE 时取更完整的许可原文。
 * 认 `LICENSE-MIT.txt` 这类带后缀的写法（punycode.js 只带这一份）。
 */
const LICENSE_FILE_PATTERN = /^(licen[cs]e|copying|unlicense|notice)([-._][a-z0-9]+)*$/i;
const LICENSE_FILE_ORDER = ["license", "licence", "copying", "unlicense", "notice"];

function licenseFileRank(fileName) {
  const lower = fileName.toLowerCase();
  const kind = LICENSE_FILE_ORDER.findIndex((name) => lower.startsWith(name));
  // 无扩展名的 LICENSE 是最常见的形态，同类别里优先；.md / .txt 之间不再区分。
  const hasExtension = lower.includes(".");
  return kind * 10 + (hasExtension ? 1 : 0);
}

function readLicenseText(packageDir) {
  if (!existsSync(packageDir)) return undefined;
  const candidates = readdirSync(packageDir)
    .filter((name) => LICENSE_FILE_PATTERN.test(name))
    .filter((name) => statSync(join(packageDir, name)).isFile())
    .sort((a, b) => licenseFileRank(a) - licenseFileRank(b) || a.localeCompare(b));
  if (!candidates.length) return undefined;
  return readFileSync(join(packageDir, candidates[0]), "utf8");
}

/**
 * 随包一起分发、却各自带许可的数据目录：包根的 LICENSE 不覆盖它们。pdf.js 的 CMap、标准字体与图像解码器
 * 由渲染进程整体内联进产物（见 packages/client/app/vite.config.ts），字体与解码器的许可要与 pdf.js 一并声明。
 */
const BUNDLED_DATA_LICENSE_DIRS = {
  "pdfjs-dist": ["cmaps", "standard_fonts", "wasm"],
};

/** 数据目录里以 LICENSE 开头的文件，按目录、文件名排序，带上相对路径作为小标题。 */
function bundledDataLicenses(name, packageDir) {
  return (BUNDLED_DATA_LICENSE_DIRS[name] ?? []).flatMap((directory) => {
    const dir = join(packageDir, directory);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((file) => file.startsWith("LICENSE"))
      .sort()
      .map((file) => `${directory}/${file}:\n\n${normalizeLicenseText(readFileSync(join(dir, file), "utf8"))}`);
  });
}

/** 许可原文按行首尾裁掉多余空白：上游文件里混有 CRLF 和成串空行，直接拼进页面会留下大片空白。 */
function normalizeLicenseText(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function pnpmJson(args) {
  return JSON.parse(
    execFileSync("pnpm", args, {
      cwd: root,
      encoding: "utf8",
      // 依赖树全量 JSON 约百 KB 量级，默认 1MB 缓冲在多版本重复时会被撑爆。
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
}

/** workspace 里的全部项目（名称 → 目录）。它们是我们自己的包，不写进第三方声明。 */
const workspaceProjects = new Map(pnpmJson(["ls", "-r", "--depth", "-1", "--json"]).map((project) => [project.name, project.path]));

/**
 * 宿主运行时里的 workspace 项目：从 @ftai/plugin-runtime 起沿 dependencies 里的 workspace 引用展开，与 pnpm deploy --prod
 * 注入的范围一致；启动壳只复制产物，单独算一项。
 */
function hostRuntimeProjects() {
  const seen = new Set();
  const queue = ["@ftai/plugin-runtime", "@ftai/client-shell"];
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const manifest = require(join(workspaceProjects.get(name), "package.json"));
    for (const [dependency, spec] of Object.entries(manifest.dependencies ?? {})) {
      if (String(spec).startsWith("workspace:")) queue.push(dependency);
    }
  }
  return [...seen];
}

const shippedProjects = [require(join(root, "package.json")).name, ...hostRuntimeProjects()];

/** @type {Record<string, Array<{ name: string; versions: string[]; paths: string[]; license: string }>>} */
const licensesBySpdx = pnpmJson([
  "licenses", "list", "--json", "--prod",
  ...shippedProjects.flatMap((name) => ["--filter", name]),
]);

/** 界面一半的产物内联的第三方包（名称@版本），按项目给出；项目没有界面一半或还没构建时为空。 */
function clientBundledPackages(project) {
  const file = join(workspaceProjects.get(project), "lib", "client.packages.json");
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8")).map(({ name, version }) => `${name}@${version}`);
}

const clientBundled = new Map(shippedProjects.map((name) => [name, clientBundledPackages(name)]).filter(([, keys]) => keys.length > 0));
const bundledKeys = new Set([...clientBundled.values()].flat());

/** 这些项目的全部依赖（含开发依赖）的许可，只从中取产物里确实内联了的那些。 */
const clientLicensesBySpdx = clientBundled.size === 0 ? {} : pnpmJson([
  "licenses", "list", "--json",
  ...[...clientBundled.keys()].flatMap((name) => ["--filter", name]),
]);

/** 同一个包的不同 peer 副本会给出多个 path，按 名称@版本 归并后只声明一次。 */
const packages = new Map();
const listings = [
  { bySpdx: licensesBySpdx, accept: () => true },
  { bySpdx: clientLicensesBySpdx, accept: (key) => bundledKeys.has(key) },
];
for (const { bySpdx, accept } of listings) {
  for (const [spdx, entries] of Object.entries(bySpdx)) {
    for (const entry of entries) {
      if (workspaceProjects.has(entry.name)) continue;
      for (const version of entry.versions ?? []) {
        const key = `${entry.name}@${version}`;
        if (!accept(key)) continue;
        const existing = packages.get(key);
        if (existing) {
          existing.paths.push(...(entry.paths ?? []));
          continue;
        }
        packages.set(key, {
          name: entry.name,
          version,
          spdx,
          paths: [...(entry.paths ?? [])],
        });
      }
    }
  }
}

function lgpl(spdx) {
  return /\bLGPL\b/.test(spdx ?? "");
}

/** 包 README 里的 Licensing 一节（到下一个二级标题为止）；sharp 的 libvips 预编译包把各组件的许可写在这里。 */
function readmeLicensing(paths) {
  for (const path of paths) {
    const readme = join(path, "README.md");
    if (!existsSync(readme)) continue;
    const section = /^## Licensing\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readFileSync(readme, "utf8"))?.[1];
    if (section?.trim()) return normalizeLicenseText(section);
  }
  return undefined;
}

/** 包的源码地址，取自 package.json 的 repository；没写时为 undefined。 */
function sourceCodeUrl(paths) {
  const manifest = paths.map((path) => join(path, "package.json")).find((file) => existsSync(file));
  const repository = manifest === undefined ? undefined : JSON.parse(readFileSync(manifest, "utf8")).repository;
  return (typeof repository === "string" ? repository : repository?.url)?.replace(/^git\+/, "").replace(/\.git$/, "");
}

/** LGPL 的包：许可全文在文末，另给源码地址。 */
function lgplNotes(paths) {
  const url = sourceCodeUrl(paths);
  return [
    "The full texts of the GNU Lesser General Public License, Version 3, and the GNU General Public License, Version 3, " +
      "are reproduced at the end of this document.",
    ...(url === undefined ? [] : [`Source code: ${url}`]),
  ];
}

/** MPL、EPL 要求以可执行形式分发时告知源码的获取方式（同 Rust 产物里的 MPL crate）。 */
function weakCopyleft(spdx) {
  return /\b(?:MPL|EPL)\b/.test(spdx ?? "");
}

/**
 * 可在几种许可中选一种的包，声明里写明选用的那种：elkjs 是 EPL-2.0 OR GPL-3.0-or-later，按 EPL-2.0 使用
 * （随包的 LICENSE.md 就是 EPL-2.0 原文）。键是包名，值是选用的 SPDX 标识。
 */
const ELECTED_LICENSES = {
  elkjs: "EPL-2.0",
};

/**
 * 发布包里不带许可文件、许可原文只在上游仓库的依赖：原文取自上游仓库对应版本的标签（标签下没有时取默认分支的某次提交，
 * 都记在目录里的 SOURCE），存在 scripts/licenses/repositories/<目录>/；同一仓库发出的多个包共用一份。按包名匹配，
 * 平台变体（如 @napi-rs/canvas-darwin-arm64）用前缀。上游仓库本身就没有许可文件的（如 lazy-val）不在这里，照旧只写 SPDX 标识。
 */
const REPOSITORY_LICENSES = [
  // 预编译包里是 Skia 编成的原生模块，Skia 的许可一并附上
  [/^@napi-rs\/canvas-/, "napi-rs-canvas"],
  [/^@sentry\/server-utils$/, "sentry-javascript"],
  [/^cordis$/, "cordis"],
  [/^react-remove-scroll-bar$/, "react-remove-scroll-bar"],
  [/^(?:objc2(?:-.+)?|block2|dispatch2)$/, "objc2"],
  [/^ts-rs$/, "ts-rs"],
  [/^tui-big-text$/, "tui-widgets"],
  [/^rquickjs-(?:core|sys)$/, "rquickjs"],
  [/^swc_sourcemap$/, "swc-sourcemap"],
  [/^(?:swc_.+|better_scoped_tls)$/, "swc"],
  [/^(?:bytes-str|par-core)$/, "ddbase"],
  [/^(?:base64-simd|vsimd)$/, "simd"],
];

/** 目录里的许可文件（双许可的 crate 常有 LICENSE-MIT 与 LICENSE-APACHE 两份；记来源的 SOURCE 不算），按文件名排序。 */
function licenseFilesIn(dir) {
  return readdirSync(dir)
    .filter((name) => /^(licen[cs]e|copying|unlicense|notice)([-._].*)?$/i.test(name) && statSync(join(dir, name)).isFile())
    .sort()
    .map((name) => normalizeLicenseText(readFileSync(join(dir, name), "utf8")));
}

/** 包名对应的上游仓库许可原文；没有登记时为空。 */
function repositoryLicenseTexts(name) {
  const dir = REPOSITORY_LICENSES.find(([pattern]) => pattern.test(name))?.[1];
  return dir === undefined ? [] : licenseFilesIn(join(vendoredLicenses, "repositories", dir));
}

/**
 * 源码派生进本仓库的上游项目（仓库根 NOTICE 的「Third-Party Source Code」逐项写明派生了哪些文件）：不是依赖，
 * 上面的依赖树里没有它们，许可与 NOTICE 原文存在 scripts/licenses/derived/<目录>/，来源记在同目录的 SOURCE。
 * `version` 填在条目的括号里：派生自确定版本的写版本，否则写派生的范围。
 */
const DERIVED_SOURCES = [
  { name: "deepseek-harness", version: "portions of the source code", dir: "deepseek-harness" },
  { name: "@earendil-works/pi-ai", version: "1.1.0, portions of the source code", dir: "pi-ai" },
  { name: "codex", version: "portions of the source code", dir: "codex" },
  { name: "hugeicons", version: "model provider icons", dir: "hugeicons" },
  { name: "iconpark", version: "model provider icons", dir: "iconpark" },
  { name: "lobe-icons", version: "model provider icons", dir: "lobe-icons" },
  { name: "lucide", version: "chat annotation icon", dir: "lucide" },
];

function derivedSourceBlocks() {
  return DERIVED_SOURCES.map(({ name, version, dir }) => [
    `The following software may be included in this product: ${name} (${version}).`,
    "This software contains the following license and notice below:",
    "",
    licenseFilesIn(join(vendoredLicenses, "derived", dir)).join("\n\n"),
  ].join("\n"));
}

/** 随包的 officecli：许可文件按 scripts/package/prepare-officecli.sh 里的版本存在 scripts/licenses/officecli/。 */
function officecliBlock() {
  const dir = join(vendoredLicenses, "officecli");
  const version = /OFFICECLI_VERSION="([^"]+)"/.exec(readFileSync(join(root, "scripts", "package", "prepare-officecli.sh"), "utf8"))?.[1];
  const vendored = readFileSync(join(dir, "VERSION"), "utf8").trim();
  if (version !== vendored) {
    throw new Error(`officecli 是 ${version ?? "未知版本"}，scripts/licenses/officecli/ 里是 ${vendored} 的许可文件：换成上游 v${version} 标签下的 LICENSE、NOTICE 与 THIRD-PARTY-NOTICES.txt，并改 VERSION`);
  }
  const files = ["LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt"].map((file) => normalizeLicenseText(readFileSync(join(dir, file), "utf8")));
  return [
    `The following software may be included in this product: OfficeCLI (${version}).`,
    "This software contains the following license and notice below:",
    "",
    files.join("\n\n"),
  ].join("\n");
}

/**
 * 随包分发的 Rust 产物与各自分发的平台：Rust 宿主（两个平台都在 Resources/binaries）与 macOS 的 Chrome 原生消息宿主。
 * 平台按发布的目标给出，各平台的依赖可能不同（如 Windows 上的 windows-sys），按平台分别展开后合并。
 * `name` 是产物所在的 package（Rust 宿主的可执行文件 ftai-rust-host 在 package ftai-host 里）。
 */
/** 构建依赖里编进二进制的 crate：openssl-src 在构建时编出 OpenSSL，静态链接进宿主（Windows 上 SQLCipher 用它）。 */
const LINKED_BUILD_CRATES = ["openssl-src"];

/** crate 里带着的上游源码，自己有许可：编进二进制的是它们，crate 自己的许可文件只管外面那层绑定。 */
const VENDORED_SOURCE_LICENSES = {
  "libsqlite3-sys": ["sqlcipher/LICENSE"],
  "openssl-src": ["openssl/LICENSE.txt"],
  // libwebp 的源码编进去；crate 这层绑定自己没有许可文件（上游仓库也没有）
  "libwebp-sys": ["vendor/COPYING", "vendor/PATENTS"],
  // 可编程工具的脚本引擎 QuickJS-NG
  "rquickjs-sys": ["quickjs/LICENSE"],
};

const SHIPPED_CRATES = [
  { manifest: join("apps", "rust-host", "Cargo.toml"), name: "ftai-host", platforms: ["aarch64-apple-darwin", "x86_64-pc-windows-msvc"] },
  // 命令行工具 ftai 放在宿主旁边随包分发
  { manifest: join("apps", "rust-host", "Cargo.toml"), name: "ftai-cli", platforms: ["aarch64-apple-darwin", "x86_64-pc-windows-msvc"] },
  { manifest: join("apps", "browser-host", "Cargo.toml"), name: "ftai-browser-host", platforms: ["aarch64-apple-darwin", "x86_64-pc-windows-msvc"] },
  // 电脑操控小程序 FtAi Computer Use.app（macOS）与 ftai-computer-use.exe（Windows）
  { manifest: join("apps", "computer-use", "Cargo.toml"), name: "cu-helper", platforms: ["aarch64-apple-darwin", "x86_64-pc-windows-msvc"] },
];

/** 上面这些产物编进去的第三方 crate：同一 crate 的同一版本只列一次。 */
function shippedCrateBlocks() {
  const shipped = new Map();
  for (const crate of SHIPPED_CRATES) {
    for (const platform of crate.platforms) {
      const metadata = JSON.parse(execFileSync("cargo", [
        "metadata", "--format-version", "1", "--manifest-path", join(root, crate.manifest), "--filter-platform", platform,
        ...(crate.name === "ftai-host" ? ["--features", "ftai-host/chatgpt"] : []),
      ], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
      const packagesById = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
      const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
      const procMacro = (pkg) => pkg.targets.some((target) => target.kind.includes("proc-macro"));
      const reached = new Set();
      const queue = [metadata.packages.find((pkg) => pkg.name === crate.name).id];
      while (queue.length > 0) {
        const id = queue.shift();
        if (reached.has(id) || procMacro(packagesById.get(id))) continue;
        reached.add(id);
        // 它自己的依赖（cc 等）只在构建时用
        if (LINKED_BUILD_CRATES.includes(packagesById.get(id).name)) continue;
        // 只沿普通依赖（dep_kinds 里 kind 为 null）展开：构建脚本与测试的依赖不编进二进制，LINKED_BUILD_CRATES 除外
        for (const dep of nodes.get(id).deps) {
          const linked = LINKED_BUILD_CRATES.includes(packagesById.get(dep.pkg).name);
          if (dep.dep_kinds.some((kind) => kind.kind === null || (linked && kind.kind === "build"))) queue.push(dep.pkg);
        }
      }
      for (const id of reached) {
        const pkg = packagesById.get(id);
        // 没有 source 的是本仓库的 crate
        if (pkg.source !== null) shipped.set(`${pkg.name}@${pkg.version}`, pkg);
      }
    }
  }
  return [...shipped.values()]
    .sort((a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en"))
    .map((pkg) => {
      const own = licenseFilesIn(dirname(pkg.manifest_path));
      const texts = own.length > 0 ? own : repositoryLicenseTexts(pkg.name);
      const vendored = (VENDORED_SOURCE_LICENSES[pkg.name] ?? []).map((file) =>
        normalizeLicenseText(readFileSync(join(dirname(pkg.manifest_path), file), "utf8")));
      const lines = [`The following software may be included in this product: ${pkg.name} (${pkg.version}).`];
      if (texts.length > 0) {
        lines.push("This software contains the following license and notice below:", "", [...texts, ...vendored].join("\n\n"));
      } else {
        lines.push(`This software is distributed under the ${pkg.license} license; no separate license file is shipped with the package.`);
        // 只有带着的上游源码有许可文件（如 libwebp-sys）：照样附上，但不当作 crate 自己的许可
        if (vendored.length > 0) lines.push("", "It includes source code under the following license and notice:", "", vendored.join("\n\n"));
      }
      // MPL 要求以可执行形式分发时告知源码的获取方式（如 nucleo-matcher），同 LGPL 的包
      if (/\bMPL\b/.test(pkg.license ?? "") && pkg.repository) lines.push("", `Source code: ${pkg.repository}`);
      return lines.join("\n");
    });
}

const sorted = [...packages.values()].sort(
  (a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en"),
);

const blocks = sorted.map((entry) => {
  const lines = [
    `The following software may be included in this product: ${entry.name} (${entry.version}).`,
  ];
  const elected = ELECTED_LICENSES[entry.name];
  if (elected !== undefined) {
    lines.push(`This software is offered under ${entry.spdx}; it is used and redistributed here under ${elected}.`);
  }
  const licenseText = entry.paths
    .map((path) => readLicenseText(path))
    .find((text) => text !== undefined);
  const repositoryTexts = licenseText === undefined ? repositoryLicenseTexts(entry.name) : [];
  if (licenseText) {
    lines.push("This software contains the following license and notice below:", "");
    lines.push(normalizeLicenseText(licenseText));
    const packageDir = entry.paths.find((path) => existsSync(path));
    for (const text of packageDir ? bundledDataLicenses(entry.name, packageDir) : []) lines.push("", text);
  } else if (repositoryTexts.length > 0) {
    lines.push("This software contains the following license and notice below:", "", repositoryTexts.join("\n\n"));
  } else if (lgpl(entry.spdx) && readmeLicensing(entry.paths) !== undefined) {
    lines.push("This software contains the following license and notice below:", "");
    lines.push(readmeLicensing(entry.paths));
  } else {
    // 少数包只声明 SPDX 标识、不随包附许可文件（例如仅靠仓库根 LICENSE 覆盖的子包）。
    // 这种情况不能静默跳过：声明的意义就是让用户看到「它按什么许可分发」。
    // SPDX 为 Unknown 时不能照抄成「按 Unknown 许可分发」——那是把解析失败当成事实展示，
    // 用户读到的会是一句没有意义的话。
    const terms =
      entry.spdx && entry.spdx !== "Unknown"
        ? `the ${entry.spdx} license`
        : "terms declared by its publisher";
    lines.push(
      `This software is distributed under ${terms}; ` +
        "no separate license file is shipped with the package.",
    );
  }
  if (lgpl(entry.spdx)) lines.push("", ...lgplNotes(entry.paths));
  // 只在必须按 MPL、EPL 使用时给源码地址：可以另选宽松许可的（如 dompurify 的 MPL-2.0 OR Apache-2.0）不算
  else if (weakCopyleft(elected ?? entry.spdx) && !/\bOR\b/.test(elected ?? entry.spdx) && sourceCodeUrl(entry.paths) !== undefined) {
    lines.push("", `Source code: ${sourceCodeUrl(entry.paths)}`);
  }
  return lines.join("\n");
});

const withFile = blocks.filter((block) => block.includes("license and notice below")).length;
const crateBlocks = shippedCrateBlocks();
const derivedBlocks = derivedSourceBlocks();
blocks.push(...derivedBlocks, officecliBlock(), ...crateBlocks);
if (sorted.some((entry) => lgpl(entry.spdx))) {
  blocks.push(
    `GNU LESSER GENERAL PUBLIC LICENSE, Version 3:\n\n${normalizeLicenseText(readFileSync(join(vendoredLicenses, "LGPL-3.0.txt"), "utf8"))}`,
    `GNU GENERAL PUBLIC LICENSE, Version 3:\n\n${normalizeLicenseText(readFileSync(join(vendoredLicenses, "GPL-3.0.txt"), "utf8"))}`,
  );
}

const document = `${NOTICES_HEADER}\n\n${blocks.map((block) => `---\n\n${block}`).join("\n\n")}\n`;
writeFileSync(outputPath, document, "utf8");

console.log(
  `已生成 ${outputPath}\nnpm 包 ${sorted.length}（含许可原文 ${withFile}，仅 SPDX 标识 ${sorted.length - withFile}），` +
    `另有源码派生的上游项目 ${derivedBlocks.length} 个、officecli 与 Rust 产物的 crate ${crateBlocks.length} 个，输出 ${(Buffer.byteLength(document, "utf8") / 1024).toFixed(1)} KB`,
);
