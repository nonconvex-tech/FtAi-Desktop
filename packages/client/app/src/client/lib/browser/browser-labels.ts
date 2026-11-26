import type { BrowserContextMenuLabels, BrowserDialogLabels } from "@shared/browser/browser-guest-events";
type Translate = (key: string) => string;

/** 系统菜单与确认框文案由当前应用语言求值，两套渲染器共用键表。 */
export function browserContextMenuLabels(t: Translate): BrowserContextMenuLabels {
  return {
    back: t("sidePanel.browser.back"),
    forward: t("sidePanel.browser.forward"),
    reload: t("sidePanel.browser.reload"),
    openLink: t("sidePanel.browser.contextMenu.openLink"),
    openLinkNew: t("sidePanel.browser.contextMenu.openLinkNew"),
    openLinkBackground: t("sidePanel.browser.contextMenu.openLinkBackground"),
    openLinkExternal: t("sidePanel.browser.contextMenu.openLinkExternal"),
    copyLink: t("sidePanel.browser.contextMenu.copyLink"),
    cut: t("sidePanel.browser.contextMenu.cut"),
    copy: t("sidePanel.browser.contextMenu.copy"),
    paste: t("sidePanel.browser.contextMenu.paste"),
    selectAll: t("sidePanel.browser.contextMenu.selectAll"),
    copyPageUrl: t("sidePanel.browser.contextMenu.copyPageUrl"),
    openExternal: t("sidePanel.browser.openExternal"),
  };
}

export function browserDialogLabels(t: Translate): BrowserDialogLabels {
  return {
    leaveTitle: t("sidePanel.browser.leaveConfirm.title"),
    leaveMessage: t("sidePanel.browser.leaveConfirm.message"),
    leaveConfirm: t("sidePanel.browser.leaveConfirm.leave"),
    leaveCancel: t("sidePanel.browser.leaveConfirm.stay"),
  };
}
