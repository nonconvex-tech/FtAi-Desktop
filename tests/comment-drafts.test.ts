import { expect, it } from "vitest";
import { createCommentDrafts } from "@/stores/react/comment-drafts";
import type { ReviewComment } from "@/types";

const line = (startLine: number, comment?: ReviewComment) => ({
  path: "/repo/a.ts",
  source: "",
  target: { side: "right", startLine, endLine: startLine } as never,
  comment,
});

it("换个地方写时，动过笔的留着，没动过笔的收起", () => {
  const drafts = createCommentDrafts(),
    range = drafts.within("甲", "第一轮"),
    lines = () => drafts.store.getState().drafts.map(({ target }) => target.startLine);
  range.open(line(1));
  range.write(drafts.store.getState().drafts[0]!, "写到一半");
  range.open(line(2));
  drafts.within("乙").open(line(3));
  expect(lines()).toEqual([1, 3]);
  expect(drafts.store.getState().drafts[0]).toMatchObject({ range: "甲", latestTurn: "第一轮", memory: { text: "写到一半" } });
  expect([range.holds("/repo/a.ts"), range.holds("/repo/b.ts"), drafts.within("乙").holds("/repo/a.ts")]).toEqual([true, false, false]);
});

it("已有的评论被发出或删除后，对它的修改作废，新写的不受影响", () => {
  const drafts = createCommentDrafts(),
    range = drafts.within("甲"),
    comment = { id: "c1", comment: "原来的" } as ReviewComment;
  range.open(line(1, comment));
  const [edit] = drafts.store.getState().drafts;
  expect(edit!.memory.text).toBe("原来的");
  range.write(edit!, "改了一半");
  range.open(line(2));
  range.write(drafts.store.getState().drafts[1]!, "新的");
  drafts.prune([comment]);
  expect(drafts.store.getState().drafts).toHaveLength(2);
  drafts.prune([]);
  expect(drafts.store.getState().drafts.map(({ memory }) => memory.text)).toEqual(["新的"]);
  expect(drafts.store.getState().written.size).toBe(1);
});
