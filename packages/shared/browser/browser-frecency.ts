/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * 地址栏 frecency 计算。
 *
 * 按 Firefox Places 的算法移植，来源 mozilla/application-services
 * `components/places/src/frecency.rs`（commit 237db6d2b7b766e7b8996c768db52ab6c1ab6a7f，MPL-2.0）；
 * 完整来源清单见 `packages/client/app/src/client/lib/licenses/upstream-sources.ts`。
 *
 * 为什么不自研排序：地址栏的排序手感是用户最敏感的部分。分桶权重、按访问来源加权、
 * 只采样最近 N 次访问这三条共同决定了主流浏览器的排序结果，用户已经习惯了；
 * 自己拍一个指数衰减公式（原来的做法）只会得到「说不上哪里不对」的列表。
 */
import type { VisitTransition } from "./browser-navigation";

const DAY_MS = 24 * 60 * 60 * 1000;

/** 分桶权重与各类访问的加成；字段名沿用上游，便于与上游逐条对照。 */
export interface FrecencySettings {
  /** 参与打分的最近访问条数上限，上游同样只采样最近这段。 */
  numVisits: number;
  firstBucketCutoffDays: number;
  secondBucketCutoffDays: number;
  thirdBucketCutoffDays: number;
  fourthBucketCutoffDays: number;
  firstBucketWeight: number;
  secondBucketWeight: number;
  thirdBucketWeight: number;
  fourthBucketWeight: number;
  defaultBucketWeight: number;
  linkVisitBonus: number;
  /** 手输访问的权重远高于其他来源：手动输入过是最强的访问意图信号。 */
  typedVisitBonus: number;
  reloadVisitBonus: number;
  defaultVisitBonus: number;
}

export const DEFAULT_FRECENCY_SETTINGS: FrecencySettings = {
  numVisits: 10,
  firstBucketCutoffDays: 4,
  secondBucketCutoffDays: 14,
  thirdBucketCutoffDays: 31,
  fourthBucketCutoffDays: 90,
  firstBucketWeight: 100,
  secondBucketWeight: 70,
  thirdBucketWeight: 50,
  fourthBucketWeight: 30,
  defaultBucketWeight: 10,
  linkVisitBonus: 100,
  typedVisitBonus: 2000,
  reloadVisitBonus: 0,
  defaultVisitBonus: 0,
};

/** 一次访问的可用于打分的字段。 */
export interface FrecencyVisit {
  visitMs: number;
  transition: VisitTransition;
}

/**
 * 按访问年龄取分桶权重。
 *
 * 上游用的是阶梯而不是连续衰减：这样「三天前五次」和「四天前五次」不会被算成
 * 两个几乎相等的分数，排序结果稳定、可解释。
 */
export function frecencyVisitWeight(settings: FrecencySettings, ageInDays: number): number {
  if (ageInDays <= settings.firstBucketCutoffDays) return settings.firstBucketWeight;
  if (ageInDays <= settings.secondBucketCutoffDays) return settings.secondBucketWeight;
  if (ageInDays <= settings.thirdBucketCutoffDays) return settings.thirdBucketWeight;
  if (ageInDays <= settings.fourthBucketCutoffDays) return settings.fourthBucketWeight;
  return settings.defaultBucketWeight;
}

/**
 * 按访问来源取加成。
 *
 * 我们不记录书签、下载和重定向，所以上游那张表里只有三类能落到这里：内部链接、
 * 手输、刷新。刷新给 0 是上游的取值——刷新不体现新的访问意图。
 */
export function frecencyTransitionBonus(settings: FrecencySettings, transition: VisitTransition): number {
  switch (transition) {
    case "typed":
      return settings.typedVisitBonus;
    case "link":
      return settings.linkVisitBonus;
    case "reload":
      return settings.reloadVisitBonus;
    default:
      return settings.defaultVisitBonus;
  }
}

/**
 * 计算一个地址的 frecency。
 *
 * 上游口径：只采样最近 `numVisits` 次访问，逐次累加 `分桶权重 × 加成/100`，再按
 * `访问总数 × 采样得分 / 采样条数` 折算回全量——因为样本只有最近十条，直接当作总分
 * 会让老站点的历史访问量白白丢掉。
 *
 * 两个容易写错的边界，都与上游保持一致：
 * - 加成为 0 的访问（刷新）依然计入采样条数，只是不加分，所以它会拉低均值。
 * - 采样得分恰好为 0 时返回 -1 而不是 0：上游用它表示「有访问但都不加分」，
 *   这类地址仍应出现在候选里，只是排在最后。
 */
export function computeFrecency(
  settings: FrecencySettings,
  input: { visitCount: number; visits: readonly FrecencyVisit[] },
  nowMs: number,
): number {
  if (input.visits.length === 0) return 0;

  const sample = [...input.visits]
    .sort((a, b) => b.visitMs - a.visitMs)
    .slice(0, settings.numVisits);

  let points = 0;
  for (const visit of sample) {
    const bonus = frecencyTransitionBonus(settings, visit.transition);
    if (bonus === 0) continue;
    const ageInDays = Math.round((nowMs - visit.visitMs) / DAY_MS);
    points += frecencyVisitWeight(settings, ageInDays) * (bonus / 100);
  }

  if (points === 0) return -1;
  // 两次向上取整，避免小站点被折算成 0 而彻底消失在候选里。
  return Math.ceil((input.visitCount * Math.ceil(points)) / sample.length);
}
