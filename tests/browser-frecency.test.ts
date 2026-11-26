import { describe, expect, it } from "vitest";
import {
  computeFrecency,
  DEFAULT_FRECENCY_SETTINGS,
  frecencyTransitionBonus,
  frecencyVisitWeight,
  type FrecencyVisit,
} from "@shared/browser/browser-frecency";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const visit = (ageDays: number, transition: FrecencyVisit["transition"]): FrecencyVisit => ({
  visitMs: NOW - ageDays * DAY_MS,
  transition,
});
const score = (visits: FrecencyVisit[], visitCount = visits.length) =>
  computeFrecency(DEFAULT_FRECENCY_SETTINGS, { visitCount, visits }, NOW);

describe("frecency 分桶与加成", () => {
  // 分桶是阶梯而不是连续衰减：这样「三天前五次」与「四天前五次」不会被算成
  // 两个几乎相等的分数，排序结果稳定且可解释。
  it.each([
    [0, 100],
    [4, 100],
    [5, 70],
    [14, 70],
    [15, 50],
    [31, 50],
    [32, 30],
    [90, 30],
    [91, 10],
    [365, 10],
  ])("第 %i 天的权重是 %i", (ageDays, weight) => {
    expect(frecencyVisitWeight(DEFAULT_FRECENCY_SETTINGS, ageDays)).toBe(weight);
  });

  it("手输访问的加成远高于链接点击，刷新不加分", () => {
    expect(frecencyTransitionBonus(DEFAULT_FRECENCY_SETTINGS, "typed")).toBe(2000);
    expect(frecencyTransitionBonus(DEFAULT_FRECENCY_SETTINGS, "link")).toBe(100);
    expect(frecencyTransitionBonus(DEFAULT_FRECENCY_SETTINGS, "reload")).toBe(0);
  });
});

describe("frecency 折算", () => {
  it("单次手输访问按分桶权重折算出得分", () => {
    for (const [ageDays, expected] of [[0, 2000], [4, 2000], [5, 1400], [15, 1000], [32, 600], [91, 200]] as const) {
      expect(score([visit(ageDays, "typed")])).toBe(expected);
    }
  });

  it("手输过的地址压过只点开过的地址", () => {
    expect(score([visit(0, "typed")])).toBeGreaterThan(score([visit(0, "link")]));
  });

  it("只采样最近十次访问，更早的记录不参与打分", () => {
    // 十次今天的链接点击 + 一次 80 天前的手输：老记录落在采样之外，
    // 得分只由最近十次决定，再按访问总数折算回全量。
    const visits = [visit(80, "typed"), ...Array.from({ length: 10 }, () => visit(0, "link"))];
    expect(score(visits, 11)).toBe(1100);
  });

  it("访问总数参与折算，避免老站点的历史量白白丢掉", () => {
    const visits = [visit(0, "link")];
    expect(score(visits, 1)).toBe(100);
    expect(score(visits, 20)).toBe(2000);
  });

  it("不加分的访问仍计入采样条数，会拉低均值", () => {
    const allLinks = score([visit(0, "link"), visit(0, "link"), visit(0, "link")]);
    const mixed = score([visit(0, "link"), visit(0, "reload"), visit(0, "reload")]);
    expect(allLinks).toBe(300);
    expect(mixed).toBeLessThan(allLinks);
  });

  it("有访问但一次都不加分时返回 -1，而不是 0", () => {
    // 上游用它表示「确实访问过，只是没有加分来源」：这类地址仍要出现在候选里，
    // 只是排在最后；返回 0 会让它被当成从未访问过而彻底消失。
    expect(score([visit(0, "reload")])).toBe(-1);
  });

  it("没有访问记录时返回 0", () => {
    expect(computeFrecency(DEFAULT_FRECENCY_SETTINGS, { visitCount: 0, visits: [] }, NOW)).toBe(0);
  });
});
