import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import channels from "../apps/browser-extension/channels.json";
import { removedFromChrome, removedInPreferences } from "../apps/electron/main/browser/external/external-install";

// 外部安装只做正式档：Chrome 按扩展 ID 记移除，判断都用正式档的 ID
const id = channels.production.extensionId;
const otherId = channels.dev.extensionId;

describe("一份 Chrome 配置里是否记着移除过", () => {
  it.each([
    ["只记着这个扩展", [id]],
    ["和别的扩展记在一起", [otherId, id]],
  ])("%s → 移除过", (_name, uninstalls) => {
    expect(removedInPreferences({ extensions: { external_uninstalls: uninstalls } }, id)).toBe(true);
  });

  it.each([
    ["配置是 null", null],
    ["配置是字符串", "extensions"],
    ["配置是数组", [{ extensions: { external_uninstalls: [id] } }]],
    ["没有 extensions", { profile: {} }],
    ["extensions 不是对象", { extensions: [id] }],
    ["没有 external_uninstalls", { extensions: { settings: { [id]: {} } } }],
    ["external_uninstalls 是字符串", { extensions: { external_uninstalls: id } }],
    ["external_uninstalls 是对象", { extensions: { external_uninstalls: { [id]: true } } }],
    ["external_uninstalls 是空数组", { extensions: { external_uninstalls: [] } }],
    ["数组里只有别的扩展", { extensions: { external_uninstalls: [otherId] } }],
  ])("%s → 没有移除过", (_name, preferences) => {
    expect(removedInPreferences(preferences, id)).toBe(false);
  });
});

describe("本机 Chrome 是否记着移除过", () => {
  let root: string;
  const removed = () => removedFromChrome({ channel: "production", chromeDirectory: root });
  async function prefs(profile: string, file: "Secure Preferences" | "Preferences", value: unknown) {
    const dir = join(root, profile);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
  }
  const record = (...ids: string[]) => ({ extensions: { external_uninstalls: ids } });
  const clean = { extensions: { settings: {} } };

  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ext-install-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("各配置都没有记录 → 没有移除过", async () => {
    await prefs("Default", "Secure Preferences", clean);
    await prefs("Default", "Preferences", clean);
    await prefs("Profile 1", "Secure Preferences", record());
    expect(await removed()).toBe(false);
  });

  it.each([
    ["Chrome 根目录", ""],
    ["Default", "Default"],
    ["Profile 2", "Profile 2"],
  ])("多个配置里只有 %s 记着 → 移除过", async (_name, marked) => {
    for (const profile of ["", "Default", "Profile 1", "Profile 2"]) {
      await prefs(profile, "Secure Preferences", profile === marked ? record(id) : clean);
      await prefs(profile, "Preferences", clean);
    }
    expect(await removed()).toBe(true);
  });

  it("只在 Preferences 里记着 → 移除过", async () => {
    await prefs("Default", "Secure Preferences", clean);
    await prefs("Default", "Preferences", record(id));
    expect(await removed()).toBe(true);
  });

  it("只在 Secure Preferences 里记着 → 移除过", async () => {
    await prefs("Default", "Secure Preferences", record(id));
    await prefs("Default", "Preferences", clean);
    expect(await removed()).toBe(true);
  });

  it("文件损坏时只跳过这个文件，同目录的另一份照常判断", async () => {
    await prefs("Default", "Secure Preferences", "{");
    await prefs("Default", "Preferences", record(id));
    expect(await removed()).toBe(true);
  });

  it("一个配置的两份文件都损坏，其余配置照常判断", async () => {
    await prefs("Default", "Secure Preferences", "{");
    await prefs("Default", "Preferences", "not json");
    await prefs("Profile 1", "Secure Preferences", record(id));
    expect(await removed()).toBe(true);
  });

  it("文件全部损坏 → 没有移除过，不报错", async () => {
    await prefs("Default", "Secure Preferences", "{");
    await prefs("Default", "Preferences", "{");
    await expect(removed()).resolves.toBe(false);
  });

  it("Chrome 根目录不存在 → 没有移除过", async () => {
    await expect(removedFromChrome({ channel: "production", chromeDirectory: join(root, "missing") })).resolves.toBe(false);
  });

  it("记着的是别的扩展 → 没有移除过", async () => {
    await prefs("Default", "Secure Preferences", record(otherId));
    await prefs("Default", "Preferences", record(otherId));
    expect(await removed()).toBe(false);
  });

  // 目录树快照：相对路径 → 文件内容（目录记为以 / 结尾的空串），用来发现新增、删除与改写
  async function snapshot(dir: string, prefix = ""): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(prefix, entry.name);
      if (entry.isDirectory()) {
        result[`${path}/`] = "";
        Object.assign(result, await snapshot(join(dir, entry.name), path));
      } else {
        result[path] = await readFile(join(dir, entry.name), "utf8");
      }
    }
    return result;
  }

  it("只读：调用前后各配置文件的内容与目录里的文件清单都不变", async () => {
    await prefs("", "Preferences", record(otherId));
    await prefs("Default", "Secure Preferences", record(otherId, id));
    await prefs("Default", "Preferences", clean);
    await prefs("Profile 1", "Secure Preferences", "{");
    await prefs("Profile 1", "Preferences", record(id));
    await prefs("Profile 2", "Secure Preferences", clean);
    const before = await snapshot(root);
    expect(await removed()).toBe(true);
    expect(await snapshot(root)).toEqual(before);
  });
});
