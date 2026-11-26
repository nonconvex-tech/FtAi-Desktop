import { createFeatureRegistry } from "@/stores/react/features";
import { createFeatureHost } from "@/stores/react/feature-host";
import { createApplication } from "@/stores/react/application";
import { applicationFixture } from "./helpers/react-application";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FeatureDefinition, FeatureMarkdownBlock, FeatureSlashCommand } from '@ftai/plugin-sdk/features';
let registry: ReturnType<typeof createFeatureRegistry>;
const registerFeature = (feature: FeatureDefinition) => registry.register(feature);
const installedFeatures = () => registry.store.getState().registrations.map(entry => entry.feature);
const findViewFeature = (id: string) => installedFeatures().find(feature => feature.id === id && feature.view);
const findMarkdownBlock = (lang: string) => registry.store.getState().markdown.get(lang);
const installedSlashCommands = () => installedFeatures().flatMap(feature => feature.slashCommands?.map(command => ({ featureId: feature.id, command })) ?? []);
import { logger } from "@/lib/logger";
import { featureMeta, viewFeature } from "./helpers/view-feature";

const Stub = () => null;

function block(lang: string): FeatureMarkdownBlock {
  return { lang, parse: (content) => content, component: Stub };
}

function slash(id: string, name: `/${string}`): FeatureSlashCommand {
  return { id, name, title: () => id, description: () => "", available: () => true, run: async () => true };
}

let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  registry = createFeatureRegistry();
  error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  registry.dispose();
  error.mockRestore();
});

test("插件注册与撤销即时反映到读取函数，订阅获得新快照", () => {
  let ids: string[] = [];
  const stop = registry.store.subscribe(state => { ids = state.registrations.map(entry => entry.feature.id); });
  expect(ids).toEqual([]);
  const dispose = registerFeature(viewFeature("plugin"));
  expect(ids).toEqual(["plugin"]);
  expect(findViewFeature("plugin")?.id).toBe("plugin");
  dispose();
  expect(ids).toEqual([]);
  expect(findViewFeature("plugin")).toBeUndefined();
  stop();
});

// 取舍在注册时定下：先注册的撤销后，被拒的不会补上，界面不因别的插件停用而无故变化。
test("插件之间先注册的优先，被拒的注册在对方撤销后也不补上", () => {
  const first = registerFeature({ ...featureMeta("same"), markdownBlocks: [block("card")] });
  const second = registerFeature({ ...featureMeta("same"), markdownBlocks: [block("card")] });
  const third = registerFeature({ ...featureMeta("third"), markdownBlocks: [block("card")] });
  expect(installedFeatures().map((feature) => feature.id)).toEqual(["same", "third"]);

  first();
  expect(installedFeatures().map((feature) => feature.id)).toEqual(["third"]);
  expect(findMarkdownBlock("card")).toBeUndefined();
  second();
  third();
  expect(installedFeatures()).toEqual([]);
});

test("同一份定义注册两次时，撤销被拒的那次不影响已接受的", () => {
  const feature = viewFeature("twice");
  const accepted = registerFeature(feature);
  const rejected = registerFeature(feature);
  rejected();
  expect(installedFeatures().map(entry => entry.id)).toEqual([feature.id]);
  accepted();
  expect(installedFeatures()).toEqual([]);
});

test("启动钩子随功能出现执行、随撤销清理，单个钩子出错不影响其他", async () => {
  const f = applicationFixture(), app = createApplication(f.services);
  await app.ready;
  const host = createFeatureHost(registry, app), cleanup = vi.fn();
  host.start();
  const bad = registry.register({ ...featureMeta('bad'), setup: () => { throw new Error('boom'); } });
  const good = registry.register({ ...featureMeta('good'), setup: () => cleanup });
  expect(error).toHaveBeenCalledOnce();
  registry.invalidate();
  expect(cleanup).not.toHaveBeenCalled();
  good();
  expect(cleanup).toHaveBeenCalledOnce();
  bad(); host.dispose(); app.dispose();
});

// 斜杠命令名用户直接输入、不带功能前缀：与应用自己的命令或先注册的命令重名（不分大小写）、名字不合法的单独跳过
test("插件斜杠命令在注册时跳过重名与不合法的，被拒的在对方撤销后也不补上", () => {
  const first = registerFeature({ ...featureMeta("team"), slashCommands: [slash("inbox", "/inbox"), slash("goal", "/Goal")] });
  const second = registerFeature({
    ...featureMeta("other"),
    slashCommands: [slash("dup", "/INBOX"), slash("bad", "/two words" as `/${string}`), slash("ok", "/recap")],
  });
  const names = () => installedSlashCommands().map(({ featureId, command }) => `${featureId}${command.name}`);
  expect(names()).toEqual(["team/inbox", "other/recap"]);
  expect(error).toHaveBeenCalledTimes(3);

  first();
  expect(names()).toEqual(["other/recap"]);
  second();
  expect(installedSlashCommands()).toEqual([]);
});
