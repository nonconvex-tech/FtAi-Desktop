import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, expect, vi } from "vitest";
import { createMessages } from "@/i18n/core";
import { createFoundation } from "@/stores/react/foundation";
import { firstPartyPluginDirs } from "../scripts/lib/plugin-runtime.mjs";
import { applicationFixture } from "./helpers/react-application";
import { foundationBrowser } from "./helpers/foundation-browser";
import enUS from "@/i18n/messages/en-US.ts";
import zhCN from "@/i18n/messages/zh-CN.ts";

type Messages = Record<string, unknown>;

// 一方插件（随插件运行时分发的那些，见 scripts/lib/plugin-runtime.mjs）的文案各自独立（在插件的 src/client/i18n/，
// 运行时经 createMessageScope 挂在私有命名空间下），不与核心文案合并；中英一致性与编译检查对核心和每个插件分别进行。
const PLUGIN_DIRS = firstPartyPluginDirs();

async function loadMessages(file: string): Promise<Messages | undefined> {
  if (!existsSync(file)) return undefined;
  return ((await import(/* @vite-ignore */ file.replaceAll("\\", "/"))) as { default: Messages }).default;
}

const FEATURE_MESSAGES = await Promise.all(PLUGIN_DIRS.map(async (dir) => ({
  name: basename(dir),
  "zh-CN": await loadMessages(join(dir, "src/client/i18n/zh-CN.ts")),
  "en-US": await loadMessages(join(dir, "src/client/i18n/en-US.ts")),
})));

const MESSAGE_SETS: Array<{ name: string; "zh-CN": Messages; "en-US": Messages }> = [
  { name: "core", "zh-CN": zhCN, "en-US": enUS },
  ...FEATURE_MESSAGES.flatMap((set) => (set["zh-CN"] && set["en-US"] ? [set as { name: string; "zh-CN": Messages; "en-US": Messages }] : [])),
];

function messageSet(name: string) {
  const set = MESSAGE_SETS.find((candidate) => candidate.name === name);
  if (!set) throw new Error(`missing message set: ${name}`);
  return set;
}

test("每个功能都同时提供中英两份文案", () => {
  expect(MESSAGE_SETS.length).toBeGreaterThan(1);
  expect(FEATURE_MESSAGES.filter((set) => !set["zh-CN"] !== !set["en-US"]).map((set) => set.name)).toEqual([]);
});

// 带复数分支的文案（en-US 的 `a | b`）必须同时传具名参数与复数索引：
// 只传数字会被 Intlify 当成复数索引，zh-CN 这类无复数分支的文案会丢掉插值。
test("多日分时天数文案在中英文下都完成插值并区分单复数", () => {
  const key = "detail.periods.multiDayOption";
  const watchlist = messageSet("watchlist");
  const zh = createMessages("zh-CN").scope(watchlist);
  const en = createMessages("en-US").scope(watchlist);
  expect(zh.t(key, { days: zh.n(3) }, 3)).toBe("3 日");
  expect(zh.t(key, { days: zh.n(1) }, 1)).toBe("1 日");
  expect(en.t(key, { days: en.n(1) }, 1)).toBe("1 day");
  expect(en.t(key, { days: en.n(3) }, 3)).toBe("3 days");
});

test("工作区提及菜单的中英文资源一致", () => {
  const keys = ["mentionMenu", "mentionPaths", "mentionPathsLoading", "mentionPathsFailed", "mentionPathsEmpty"] as const;
  for (const key of keys) {
    expect(zhCN.chat.composer[key]).toBeTruthy();
    expect(enUS.chat.composer[key]).toBeTruthy();
  }
});

vi.mock("@/services/impl/persistence.service.electron", () => ({
  persistenceServiceElectron: { set: vi.fn().mockResolvedValue(undefined) },
}));

test("中英文键一致，范围文案随语言即时切换并同步 document lang", async () => {
  for (const set of MESSAGE_SETS) {
    expect(collectLeafKeys(set["zh-CN"]).sort(), set.name).toEqual(collectLeafKeys(set["en-US"]).sort());
  }
  // 用最小 document 替身验证语言入口，避免依赖 Electron 或完整浏览器。
  foundationBrowser();
  const f = applicationFixture();
  const foundation = createFoundation(f.services.foundation);
  await foundation.connect();
  const i18n = { global: foundation.messages };
  const setLocalePreference = foundation.preferences.setLocale;
  vi.stubGlobal("document", { documentElement: { lang: "" } });
  try {
    await setLocalePreference("zh-CN");
    expect(i18n.global.t("stockChart.candleRange.options.all")).toBe("至今");
    expect(i18n.global.t("stockChart.header.labels.vwap")).toBe("均价");
    expect(i18n.global.t("stockChart.tooltip.vwap")).toBe("当日均价");
    expect(document.documentElement.lang).toBe("zh-CN");
    await setLocalePreference("en-US");
    expect(i18n.global.t("stockChart.candleRange.options.all")).toBe("All to date");
    expect(i18n.global.t("stockChart.header.labels.vwap")).toBe("VWAP");
    expect(i18n.global.t("stockChart.tooltip.vwap")).toBe("Daily VWAP");
    expect(document.documentElement.lang).toBe("en-US");
  } finally {
    foundation.dispose();
    vi.unstubAllGlobals();
  }
});

test("功能文案作用域互相隔离，与核心同名的键也只解析到本作用域", async () => {
  const runtime = createMessages();
  const applyLocale = runtime.apply, createMessageScope = runtime.scope, i18n = { global: runtime };
  applyLocale("zh-CN");
  const first = createMessageScope({ "zh-CN": { title: "甲" }, "en-US": { title: "A" } });
  const second = createMessageScope({ "zh-CN": { title: "乙" }, "en-US": { title: "B" } });
  const shadow = createMessageScope({
    "zh-CN": { common: { cancel: "自定义取消" } },
    "en-US": { common: { cancel: "Custom cancel" } },
  });
  expect(first.t("title")).toBe("甲");
  expect(second.t("title")).toBe("乙");
  expect(shadow.t("common.cancel")).toBe("自定义取消");
  expect(i18n.global.t("common.cancel")).toBe("取消");
  applyLocale("en-US");
  expect(first.t("title")).toBe("A");
  expect(shadow.t("common.cancel")).toBe("Custom cancel");
  runtime.dispose();
});

// 递归收集消息树中所有叶子键（点号路径），供逐条编译。
function collectLeafKeys(node: unknown, prefix = ""): string[] {
  if (typeof node === "string") return [prefix];
  if (!node || typeof node !== "object") return [];
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    collectLeafKeys(value, prefix ? `${prefix}.${key}` : key),
  );
}

// Intlify 在运行时才编译消息，语法错误（如裸 `@` 被当作链接语法）会直接抛到
// 组件渲染阶段并上报 Sentry。这里提前把每条文案编译一遍，在 CI 阶段拦住。
for (const [name, locale, messages] of MESSAGE_SETS.flatMap((set) => (
  (["zh-CN", "en-US"] as const).map((locale) => [set.name, locale, set[locale]] as const)
))) {
  test(`${name} ${locale} 全部文案可被 Intlify 编译`, () => {
    const runtime = createMessages(locale);
    const scope = runtime.scope({ 'zh-CN': messages, 'en-US': messages });
    const failures: string[] = [];
    for (const key of collectLeafKeys(messages)) {
      try {
        scope.t(key);
      } catch (error) {
        failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    runtime.dispose();
    expect(failures, "编译失败的文案（裸 `@` 请写成 {'@'}）").toStrictEqual([]);
  });
}

// 0.12 宿主的名字（DSH）不能出现在界面上：核心与插件的文案、插件在「功能与插件」页的名称与说明都查一遍。
// 只看名字本身（前面不是字母），handshake 一类的词不算。
const LEGACY_HOST_NAME = /(?<![a-z])dsh/i;
const FEATURE_LOCALES: Array<[string, unknown]> = PLUGIN_DIRS.flatMap((dir) => {
  const localeDir = join(dir, "locale");
  if (!existsSync(localeDir)) return [];
  return readdirSync(localeDir).filter((name) => name.endsWith(".json"))
    .map((name) => [`${basename(dir)}/locale/${name}`, JSON.parse(readFileSync(join(localeDir, name), "utf8"))] as [string, unknown]);
});

function collectLeafValues(node: unknown, prefix = ""): Array<[string, string]> {
  if (typeof node === "string") return [[prefix, node]];
  if (!node || typeof node !== "object") return [];
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    collectLeafValues(value, prefix ? `${prefix}.${key}` : key),
  );
}

test("界面文案里没有 0.12 宿主的名字", () => {
  expect(FEATURE_LOCALES.length).toBeGreaterThan(0);
  const sources: Array<[string, unknown]> = [
    ...MESSAGE_SETS.flatMap((set) => (["zh-CN", "en-US"] as const).map((locale) => [`${set.name} ${locale}`, set[locale]] as [string, unknown])),
    ...FEATURE_LOCALES,
  ];
  const found = sources.flatMap(([source, messages]) =>
    collectLeafValues(messages).filter(([, text]) => LEGACY_HOST_NAME.test(text)).map(([key]) => `${source}: ${key}`));
  expect(found).toStrictEqual([]);
});
