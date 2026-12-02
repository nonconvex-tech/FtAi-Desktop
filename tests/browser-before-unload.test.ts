import { describe, expect, it } from "vitest";
import { parseBrowserDialogLabels } from "@shared/browser/browser-guest-events";

const LABELS = {
  leaveTitle: "确认离开此页面？",
  leaveMessage: "系统可能不会保存你所做的更改。",
  leaveConfirm: "离开",
  leaveCancel: "留在此页",
};

describe("parseBrowserDialogLabels", () => {
  it("四项齐全时原样返回", () => {
    expect(parseBrowserDialogLabels(LABELS)).toEqual(LABELS);
  });

  it("缺项、空串、非字符串一律整组拒绝", () => {
    expect(parseBrowserDialogLabels({ ...LABELS, leaveConfirm: undefined })).toBeNull();
    expect(parseBrowserDialogLabels({ ...LABELS, leaveConfirm: "" })).toBeNull();
    expect(parseBrowserDialogLabels({ ...LABELS, leaveConfirm: "   " })).toBeNull();
    expect(parseBrowserDialogLabels({ ...LABELS, leaveConfirm: 123 })).toBeNull();
    expect(parseBrowserDialogLabels(null)).toBeNull();
    expect(parseBrowserDialogLabels("离开")).toBeNull();
  });

  it("超长文案拒绝——对话框文案来自 Renderer，不能让它撑爆原生弹窗", () => {
    expect(parseBrowserDialogLabels({ ...LABELS, leaveMessage: "长".repeat(201) })).toBeNull();
    expect(parseBrowserDialogLabels({ ...LABELS, leaveMessage: "长".repeat(200) })).not.toBeNull();
  });
});
