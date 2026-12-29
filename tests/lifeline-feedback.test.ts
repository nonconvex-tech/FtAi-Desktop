/** 不登录提交反馈：送出的状态不超上限，各种回应对应到界面上的结果。 */
import { describe, expect, it } from "vitest";
import type { LifelineSituation } from "../apps/electron/main/lifeline/scene";
import { describeSituation, outcomeOf } from "../apps/electron/main/lifeline/submission";
import { newestWithin } from "../apps/electron/main/lifeline/zip";

const situation: LifelineSituation = {
  host: { kind: "ready", safeMode: null },
  page: { kind: "running" },
  slow: false,
  unresponsive: false,
  tools: false,
  feedback: true,
  safeModeSeen: false,
};

describe("不登录提交反馈", () => {
  it("只带状况与末尾的技术细节，不带另一份安装的位置", () => {
    const failed = JSON.parse(describeSituation({ ...situation, host: { kind: "failed", detail: `${"x ".repeat(5_000)}port in use` } }));
    expect(failed).toMatchObject({ host: "failed", page: "running", safeMode: false });
    expect(failed.hostDetail).toMatch(/port in use$/);
    const occupied = describeSituation({ ...situation, host: { kind: "occupied", executable: "/Users/someone/FtAi.app", version: null } });
    expect(occupied).not.toContain("someone");
  });

  it("状态不超过服务端的上限", () => {
    const detail = "\u0001".repeat(5_000);
    const state = describeSituation({ ...situation, host: { kind: "failed", detail }, page: { kind: "failed", detail } });
    expect(Buffer.byteLength(state)).toBeLessThanOrEqual(8 * 1024);
    expect(JSON.parse(state)).toEqual({ host: "failed", page: "failed", safeMode: false });
  });

  it("按回应给出结果，认不出的交给调用处当失败处理", () => {
    expect(outcomeOf(201, { reference: "1024" }, null)).toEqual({ state: "sent", reference: "1024" });
    expect(outcomeOf(429, { code: "FEEDBACK_RATE_LIMITED" }, "61")).toEqual({ state: "failed", reason: "tooMany", retryAfterMinutes: 2 });
    expect(outcomeOf(429, undefined, null)).toMatchObject({ reason: "tooMany", retryAfterMinutes: 1 });
    expect(outcomeOf(403, { code: "FEEDBACK_ANONYMOUS_DISABLED" }, null)).toMatchObject({ reason: "closed" });
    expect(outcomeOf(400, { code: "FEEDBACK_CONTACT_EMAIL_INVALID" }, null)).toMatchObject({ reason: "email" });
    expect(outcomeOf(400, { code: "SENSITIVE_WORDS_BLOCKED" }, null)).toMatchObject({ reason: "content" });
    expect(outcomeOf(200, "<html>请先登录网络</html>", null)).toBeUndefined();
    expect(outcomeOf(201, {}, null)).toBeUndefined();
    expect(outcomeOf(500, undefined, null)).toBeUndefined();
  });

  it("日志放不下时留最新的", () => {
    const logs = [{ name: "today", data: Buffer.from("today") }, { name: "yesterday", data: Buffer.from("yesterday") }];
    const names = (budget: number) => newestWithin(logs, budget).map(({ name, data }) => [name, data.toString()]);
    expect(names(100)).toEqual([["today", "today"], ["yesterday", "yesterday"]]);
    expect(names(8)).toEqual([["today", "today"], ["yesterday", "day"]]);
    expect(names(3)).toEqual([["today", "day"]]);
    expect(names(0)).toEqual([]);
  });
});
