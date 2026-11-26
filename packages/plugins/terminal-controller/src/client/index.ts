/** 功能先于标签快照恢复注册，terminal remote 仍由原连接管理。 */
import type { Context } from "cordis";
import type {} from "@ftai/plugin-sdk/features";
import { createLogger, keyCombo, openExternal } from '@ftai/plugin-sdk/app'
import { track } from '@ftai/plugin-sdk-internal/app'
import { IconTerminal2 } from "@tabler/icons-react";
import type { TerminalRemote } from "./model.ts";
import { ClientTerminals } from "./service.ts";
import { createTerminalSessions } from "./feature/session-resources.ts";
import {
  directoryName,
  restoreTerminalTab,
  saveTerminalTab,
  TERMINAL_FEATURE_ID,
  type TerminalTabData,
} from "./feature/tab.ts";
import {
  createTerminalBridge,
  createTerminalHandles,
} from "./react/runtime.ts";
import { createTerminalComponents } from "./react/View.tsx";
import zhCN from "./i18n/zh-CN.ts";
import enUS from "./i18n/en-US.ts";
import zhMeta from "../../locale/zh-CN.json";
import enMeta from "../../locale/en.json";
import { migrateLegacyStorage } from "./legacy-storage.ts";
export * from "./service.ts";
/** 固定插件所有者，不能让正式构建压缩后的函数名成为元数据关联键。 */
export const name = "@ftai/plugin-terminal-controller";
export const inject = ["ftaiFeatures", "remote"];
export function apply(ctx: Context) {
  // 先把 0.12/0.13.0 留下的旧前缀存储搬到新前缀，之后恢复绑定、关闭请求与 shell 偏好都只读新键。
  migrateLegacyStorage();
  const messages = ctx.ftaiFeatures.createMessageScope({
    "zh-CN": {
      ...zhCN,
      feature: {
        name: zhMeta.meta.title,
        description: zhMeta.meta.description,
      },
    },
    "en-US": {
      ...enUS,
      feature: {
        name: enMeta.meta.title,
        description: enMeta.meta.description,
      },
    },
  });
  const logger = createLogger("terminal"),
    bridge = createTerminalBridge(() => ctx.ftaiFeatures.invalidate());
  const sessions = createTerminalSessions({
    ...bridge,
    t: messages.t,
    logger,
    keyCombo: keyCombo,
    openExternal: openExternal,
  });
  const handles = createTerminalHandles(sessions);
  const { View, Runtime } = createTerminalComponents(
    bridge,
    sessions,
    handles,
    messages,
  );
  ctx.ftaiFeatures.register({
    id: TERMINAL_FEATURE_ID,
    name: () => messages.t("feature.name"),
    description: () => messages.t("feature.description"),
    // 内置功能：常开，「功能与插件」页不列（宿主清单同样标为 always_on）
    alwaysOn: true,
    overlay: Runtime,
    sidePanelTab: {
      component: View,
      icon: IconTerminal2,
      title: ({ data }: { data: TerminalTabData }) =>
        data.title || directoryName(data.cwd) || messages.t("label"),
      tooltip: ({ data }) =>
        data.exited ? `${data.cwd} · ${messages.t("exitedBadge")}` : data.cwd,
      dimmed: ({ data }) => Boolean(data.exited),
      surfaces: ["bottom", "side"],
      shortcutCommand: "new",
      create: {
        label: () => messages.t("label"),
        available: () => !!bridge.workspace?.localAvailable,
        // 应用只在用户新建终端标签（右栏菜单或快捷键）时调用它，恢复上次的标签不经这里，所以在这里记一次新建。
        data: (): TerminalTabData => {
          track(TERMINAL_FEATURE_ID, "create");
          return {
            sessionId: bridge.workspace?.sessionId ?? "",
            contentId: crypto.randomUUID(),
            cwd: bridge.workspace?.cwd ?? "",
            title: "",
          };
        },
      },
      persist: { save: saveTerminalTab, restore: restoreTerminalTab },
      transferSession: (data: TerminalTabData, fromSessionId: string, toSessionId: string): TerminalTabData => {
        if (data.sessionId !== fromSessionId) return data
        handles.close(data);
        void bridge.closeTerminal(data).catch((error) => {
          if (!bridge.disposed) logger.warn("close failed", { error });
        });
        return {
          sessionId: toSessionId,
          contentId: data.contentId,
          cwd: data.cwd,
          title: data.title,
        };
      },
      dispose: ({ data }) => {
        handles.close(data);
        void bridge.closeTerminal(data).catch((error) => {
          if (!bridge.disposed) logger.warn("close failed", { error });
        });
      },
      focus: ({ data }) => {
        if (data.handle) sessions.focusTerminalSession(data.handle);
      },
    },
    commands: [
      {
        id: "new",
        label: () => messages.t("newTerminal"),
        run: () => {
          bridge.openFeatureTab();
        },
        shortcut: { mac: "ctrl+shift+`", other: "mod+shift+`" },
        available: () =>
          !!bridge.workspace?.localAvailable && !bridge.workspace.settingsOpen,
      },
    ],
  });
  ctx.effect(
    () => () => {
      bridge.dispose();
      handles.dispose();
    },
    "terminal: React resources",
  );
  ctx.inject(["remote.ftaiTerminal"], (scope) => {
    const model = new ClientTerminals(scope, scope.get('remote.ftaiTerminal') as unknown as TerminalRemote);
    scope.effect(() => bridge.bindModel(model), "terminal: React model");
  });
}
