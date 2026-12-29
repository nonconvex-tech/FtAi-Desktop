import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLOSED_FUSES } from "../scripts/lib/node-fuses.mjs";
import { pluginRuntime } from "../scripts/lib/plugin-runtime.mjs";

/**
 * 外壳与引擎的静态守卫：
 * 1. 不把主程序当 Node 用：安装包里 Electron 的 Node 开关是关的（scripts/lib/node-fuses.mjs），`ELECTRON_RUN_AS_NODE`、
 *    `child_process.fork`、拿 `process.execPath` 起脚本都不起作用；开发版没关，写了照样能跑，打了包才坏。
 * 2. 要关的三项一项都不能少，两边的打包钩子都要调它。
 * 3. Rust 不用标准库的锁，用 `parking_lot`：持锁的线程 panic 之后，标准库的锁每次 `lock().unwrap()` 都跟着 panic。
 * 4. 文案不让用户去开系统的排障工具、敲命令、重启电脑（CONSTITUTION.md 第四条）。
 * 5. 会再读回来的文件不直接覆写：写到一半退出或断电，新旧内容都没了。Rust 用 `ftai-atomic-write`，主进程用
 *    `resilient-file.ts`，插件用各自的原子替换。先写临时文件再改名的，变量名以 `temp`、`tmp` 开头就不算。其余的登记在 `DIRECT_WRITES`。
 *
 * 下游发行版在自己的仓库里跑它时（换了插件运行时，见 scripts/lib/plugin-runtime.mjs），它的代码一起查。
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const CODE = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".rs", ".sh", ".ps1", ".json", ".yml", ".html"]);

/** 第 5 条的例外与原因。文件不再直接写之后要从这里删掉。 */
const DIRECT_WRITES: Record<string, string> = {
  "apps/electron/main/device-id.ts": "随机标识，读不出时重新生成",
  "apps/electron/main/ipc/attachments.ipc.ts": "下载目录里的新文件与临时图片",
  "apps/electron/main/lifeline/diagnostics.ts": "导出给用户的诊断包",
  "apps/electron/main/resilient-file.ts": "原子替换的实现",
  "apps/rust-host/crates/cli/src/complete.rs": "整份由我们生成的 fish 补全",
  "apps/rust-host/crates/cli/src/main.rs": "导出给用户的二维码图片",
  "apps/rust-host/crates/cli/src/prefs.rs": "只有界面语言，读不出时按系统语言",
  "apps/rust-host/crates/ext/src/lib.rs": "测试时生成类型文件",
  "apps/rust-host/crates/install-source/src/archive.rs": "解压到临时目录",
  "apps/rust-host/crates/linux-setup/src/autostart.rs": "整份由我们生成的服务文件",
  "apps/rust-host/crates/plugin-packages/src/installer.rs": "源配置每次安装都重写，清单只在没有时新建",
  "apps/rust-host/crates/process-guard/src/unix.rs": "进程登记，读不出时不动那个进程",
  "apps/rust-host/plugins/code-mode/src/bin/ftai-code-worker.rs": "测试沙箱用的探针程序",
  "apps/rust-host/plugins/files/src/entries.rs": "用户自己的文件，直接写才能保留它的属性与链接",
  "apps/rust-host/plugins/packs/src/store.rs": "只记安装来源，读不出时按不知道来源",
  "apps/rust-host/plugins/remote-control/src/lib.rs": "随机标识，读不出时重新生成",
  "apps/rust-host/plugins/skills/src/install.rs": "在暂存目录里准备安装，成功后才换上",
  "apps/rust-host/plugins/skills/src/source.rs": "下载到临时目录",
  "packages/plugin-runtime/src/settings.ts": "只在文件不存在时新建",
  "packages/plugin-runtime/src/storage-json.ts": "原子替换的实现",
  "packages/plugins/documents/src/edge-screenshot.ts": "截图用的临时网页",
  "packages/plugins/documents/src/office.ts": "临时目录里的中间文件",
  "packages/plugins/superagent/src/index.ts": "模型写的信源，写坏了由它重写",
};

interface Source {
  /** 相对本仓库根目录，用 `/` 分隔；下游的文件以 `../` 开头。 */
  path: string;
  text: string;
}

function workspaceRoot(dir: string): string {
  while (!existsSync(join(dir, "pnpm-workspace.yaml"))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error("插件运行时不在 pnpm workspace 里");
    dir = parent;
  }
  return dir;
}

/** 跳过依赖与构建产物：点开头的目录、`node_modules`、`target`、`binaries`、`dist*`，以及各包里编译出来的 `lib`。 */
function walk(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const isPackage = entries.some((entry) => entry.name === "package.json");
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isFile()) return CODE.has(extname(entry.name)) && path !== SELF ? [path] : [];
    if (!entry.isDirectory() || /^(\..*|node_modules|target|binaries|dist(-.*)?)$/.test(entry.name)) return [];
    return isPackage && entry.name === "lib" ? [] : walk(path);
  });
}

/** 去掉注释与 Rust 文件末尾的单测模块。字符串里的 `://` 不算注释。 */
function withoutComments({ path, text }: Source): Source {
  const production = path.endsWith(".rs") ? text.replace(/#\[cfg\((all\()?test\b[^\n]*\n(#\[[^\n]*\n)*mod \w+ \{[\s\S]*$/, "") : text;
  return { path, text: production.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1") };
}

const FILES = [...new Set([ROOT, workspaceRoot(pluginRuntime().dir)].flatMap(walk))]
  .map((path): Source => ({ path: relative(ROOT, path).replaceAll("\\", "/"), text: readFileSync(path, "utf8") }));
const UNCOMMENTED = FILES.map(withoutComments);
const SHIPPED = UNCOMMENTED.filter(({ path }) => !/(^|\/)(tests?|examples|scripts)\/|\.test\.|\/tests\.rs$/.test(path));

function select(sources: Source[], pattern: RegExp): Source[] {
  const selected = sources.filter(({ path }) => pattern.test(path));
  // 目录改了名而这里没跟着改时，查不到东西不能算通过
  if (selected.length === 0) throw new Error(`没有文件匹配 ${String(pattern)}`);
  return selected;
}

/** 每处命中一行，写明文件与命中的文字。 */
function hits(sources: Source[], pattern: RegExp): string[] {
  return sources.flatMap(({ path, text }) => [...text.matchAll(pattern)].map(([match]) => `${path}: ${match.replace(/\s+/g, " ")}`));
}

describe("架构守卫", () => {
  it("不把主程序当 Node 用", () => {
    // 起别的程序时把这个变量去掉的不算
    expect(hits(UNCOMMENTED, /(?<!env_remove\(")ELECTRON_RUN_AS_NODE/g)).toEqual([]);
    const app = select(SHIPPED, /^(\.\.\/)?(apps\/electron|packages|ts-plugins)\//);
    expect(hits(app, /\b(spawn|execFile)(Sync)?\(\s*process\.execPath\b|\bchild_?process\.fork\(|\{[^{}]*\bfork\b[^{}]*\} from ["'](node:)?child_process["']/gi)).toEqual([]);
  });

  it("打包时关掉三项 Node 开关", () => {
    expect([...CLOSED_FUSES].sort()).toEqual(["EnableNodeCliInspectArguments", "EnableNodeOptionsEnvironmentVariable", "RunAsNode"]);
    for (const { path, text } of select(FILES, /^(\.\.\/)?electron-builder\.yml$/)) {
      expect(text, path).toMatch(/^afterPack: scripts\/package\/after-pack\.cjs$/m);
    }
    for (const { path, text } of select(FILES, /^(\.\.\/)?scripts\/package\/after-pack\.cjs$/)) {
      expect(text, path).toMatch(/^ {2}await closeNodeFuses\(context\);$/m);
    }
  });

  it("Rust 不用会中毒的锁", () => {
    expect(hits(select(SHIPPED, /\.rs$/), /\.lock\(\)\s*\.(unwrap|expect)\(/g)).toEqual([]);
    // 两个独立的小程序沿用标准库的锁，中毒时取回里面的值接着用
    const engine = select(FILES, /^(?!apps\/(browser-host|computer-use)\/).*\.rs$/);
    expect(hits(engine, /\bstd::(sync::|\{[^;]*?\bsync::)(\{[^;]*?\b)?(Mutex|RwLock|Condvar)\b/g)).toEqual([]);
  });

  it("文案不让用户自己排查系统", () => {
    // 这一句是告诉模型哪些应用不能操控
    const shown = SHIPPED.filter(({ path }) => path !== "apps/rust-host/plugins/computer-use/src/lib.rs");
    expect(hits(shown, /钥匙串访问|活动监视器|任务管理器|事件查看器|注册表编辑器|重(新)?启(动)?(一下|你的|您的)?(计算机|电脑|操作系统|系统|Mac)/g)).toEqual([]);
    expect(hits(shown, /\b(Keychain Access|Activity Monitor|Task Manager|Event Viewer|Registry Editor)\b|\b(restart|reboot)(ing)? (your |the )?(computer|mac|pc|machine|system)\b/gi)).toEqual([]);
    // 命令行工具本来就在终端里用，只查界面
    const screens = select(shown, /^(\.\.\/)?(apps\/electron|packages|ts-plugins)\/.*\.(tsx?|json|html)$/);
    expect(hits(screens, /在(系统)?(终端|命令行|命令提示符|PowerShell)(中|里)?(运行|执行|输入)|\b(run|type|enter|paste)\b[^"'`\n]{0,60}\bin (a |the |your )?(terminal|command prompt|powershell)\b/gi)).toEqual([]);
  });

  it("会再读回来的文件不直接覆写", () => {
    const writers = select(SHIPPED, /^(\.\.\/)?(apps\/(electron|rust-host)|packages\/(plugin-runtime|plugins)|ts-plugins|rust-plugins|commercial-host)\//)
      .filter(({ path }) => !path.includes("/src/client/"));
    const direct = hits(writers, /\b(fs::write|File::create|writeFile|writeFileSync|createWriteStream)\((?!\s*&?(temp|tmp))/g);
    const files = [...new Set(direct.map((hit) => hit.slice(0, hit.indexOf(": "))))].sort();
    expect(files).toEqual(Object.keys(DIRECT_WRITES).sort());
  });
});
