import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFeatureActions } from '@/stores/react/feature-actions';
import { createFeatureRegistry } from '@/stores/react/features';
import { createFeatureHost } from '@/stores/react/feature-host';
import { createShell } from '@/stores/react/shell';
import { createApplication } from '@/stores/react/application';
import { applicationFixture } from './helpers/react-application';
import { featureMeta } from './helpers/view-feature';
import type { FeatureDefinition } from '@ftai/plugin-sdk/features';
let f: ReturnType<typeof applicationFixture>, app: ReturnType<typeof createApplication>, registry: ReturnType<typeof createFeatureRegistry>, host: ReturnType<typeof createFeatureHost>, shell: ReturnType<typeof createShell>;
const actions = new Map<string, ReturnType<typeof createFeatureActions>>();
let show: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  f = applicationFixture(); show = f.services.foundation.notifications.show; show.mockResolvedValue(true);
  app = createApplication(f.services); await app.ready;
  registry = createFeatureRegistry(); host = createFeatureHost(registry, app); host.start(); shell = createShell(app, host); actions.clear();
});
afterEach(() => { shell.dispose(); host.dispose(); registry.dispose(); app.dispose(); });
function registerFeature(definition: FeatureDefinition) {
  const remove = registry.register(definition), entry = registry.store.getState().registrations.at(-1)!;
  actions.set(definition.id, createFeatureActions(app, shell, entry, {}, () => true));
  return () => { actions.delete(definition.id); remove(); };
}
const notifyFeature = (id: string, notice: {title: string; body: string; onClick?(): void}) => actions.get(id)?.notify(notice) ?? Promise.resolve(false);
const clickFeatureNotification = (tag: string) => f.events.notificationClick.emit({ tag } as never);

/** 最近一次发出的通知带的 tag。 */
function lastTag(): string {
  return show.mock.lastCall?.[0].tag;
}

// 插件经公开接口的 notify 发通知：只在后台发，点击时主进程回传 tag，按它找回插件的回调
it("插件通知带 tag 发出，点击时调用回调；点过的不再调用", async () => {
  const dispose = registerFeature(featureMeta("probe"));
  const onClick = vi.fn();

  expect(await notifyFeature("probe", { title: "标题", body: "正文", onClick })).toBe(true);
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: "标题", body: "正文", onlyWhenBackground: true, tag: expect.any(String) }));
  clickFeatureNotification(lastTag());
  expect(onClick).toHaveBeenCalledTimes(1);
  clickFeatureNotification(lastTag());
  expect(onClick).toHaveBeenCalledTimes(1);
  dispose();
});

it("没发出的不记下回调；没注册的功能不发；没有回调的不带 tag", async () => {
  const dispose = registerFeature(featureMeta("probe"));
  const onClick = vi.fn();

  show.mockResolvedValueOnce(false);
  expect(await notifyFeature("probe", { title: "t", body: "b", onClick })).toBe(false);
  clickFeatureNotification(lastTag());
  expect(onClick).not.toHaveBeenCalled();

  expect(await notifyFeature("missing", { title: "t", body: "b", onClick })).toBe(false);
  expect(show).toHaveBeenCalledTimes(1);

  expect(await notifyFeature("probe", { title: "t", body: "b" })).toBe(true);
  expect(lastTag()).toBeUndefined();
  dispose();
});

// 热替换时插件撤销旧的一份定义、注册新的一份：旧通知的回调属于旧代码，不再调用
it("功能撤销或热替换之后，旧通知的点击不再调用回调", async () => {
  const definition = featureMeta("probe");
  const dispose = registerFeature(definition);
  const onClick = vi.fn();
  await notifyFeature("probe", { title: "t", body: "b", onClick });
  const tag = lastTag();

  dispose();
  const replaced = registerFeature({ ...definition });
  clickFeatureNotification(tag);
  expect(onClick).not.toHaveBeenCalled();
  replaced();
});

it("回调抛错不影响之后的点击", async () => {
  const dispose = registerFeature(featureMeta("probe"));
  await notifyFeature("probe", { title: "t", body: "b", onClick: () => { throw new Error("boom"); } });
  expect(() => clickFeatureNotification(lastTag())).not.toThrow();

  const onClick = vi.fn();
  await notifyFeature("probe", { title: "t", body: "b", onClick });
  clickFeatureNotification(lastTag());
  expect(onClick).toHaveBeenCalledTimes(1);
  dispose();
});
