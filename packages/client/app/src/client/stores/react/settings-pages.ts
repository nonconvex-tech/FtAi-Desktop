import type { ReactApplication } from "./application";

/**
 * 电脑操控是唯一占侧栏的一方功能设置页。
 * 入口在「集成」组浏览器之后，插件停用后仍在，页面里给启用开关。
 */
/** 电脑操控的功能 id；侧栏页与「功能与插件」二级页的排除都按它判断，设置页 id 由它派生。 */
export const COMPUTER_USE_FEATURE_ID = "computer-use";
export const COMPUTER_USE_SETTINGS_ID = `feature:${COMPUTER_USE_FEATURE_ID}`;
/** 电脑操控的包名；插件管理列表按包名列出一方功能，停用的插件也还在列表里。 */
export const COMPUTER_USE_PLUGIN_NAME = "@ftai/plugin-computer-use";

/**
 * 侧栏入口在不在只看插件管理列表里有没有这个包：停用不影响（停用的插件仍在列表里）。
 * 不支持电脑操控的系统（非 macOS、macOS 14 以下）上宿主不装这一行，列表里没有它，就不加这一条；
 * 平台判断只在宿主（`ftai_plugin_computer_use::supported`），这里不再判断。列表由启动时的
 * `pluginManagement.connect()` 异步读到，调用方要订阅该 store，读到后侧栏才会出现这一条。
 */
export function computerUseListed(app: ReactApplication | undefined): boolean {
  return (
    app?.pluginManagement?.store
      .getState()
      .features.some((plugin) => plugin.name === COMPUTER_USE_PLUGIN_NAME) ?? false
  );
}

/** 业务可用性供导航和页面表共同消费；不可用的历史位置也按同一规则回退。 */
export function coreSettingsAvailable(
  app: ReactApplication,
  id: string,
): boolean {
  switch (id) {
    case "general":
    case "keybindings":
    case "archivedProjects":
      return true;
    case "account":
      return !!app.personalSettings;
    case "personalization":
      return !!app.personalization;
    case "models":
      return !!app.modelsSettings;
    case "network":
      return !!app.networkSettings;
    case "dataSources":
      return !!app.dataSourcesSettings;
    case "worktrees":
      return !!app.worktreeSettings;
    case "storage":
      return !!app.storageSettings;
    case "features":
      return !!app.pluginManagement;
    case "browserData":
      return !!app.browserSettings;
    // 画中画是核心页（两路共用的全局开关），画中画核心随应用创建；漏登记时导航会把它当成插件设置页，点了进不去。
    case "agentView":
      return !!app.agentView;
    // 电脑操控设置页是常驻侧栏的一级页，不是「功能与插件」的二级页：停用时注册表里没有它，
    // 若按插件设置页判断可用性，关掉后这一入口就打不开，用户再也找不到重新开启的地方。
    case COMPUTER_USE_SETTINGS_ID:
      return computerUseListed(app);
    // 旧版数据升级迁移页（"import"）已从设置页隐藏，后台导入与台账仍保留，待 0.11.x 及以下用户完成升级后一并删除代码。
    default:
      return false;
  }
}
