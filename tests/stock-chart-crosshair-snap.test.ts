import { expect, it } from "vitest";
import { snapCategoryCrosshair } from "@/components/shared/stock-chart/model";

it("snaps the crosshair on category x axes and keeps their own axisPointer options", () => {
  const option = snapCategoryCrosshair({
    xAxis: [
      { type: "category", data: ["a"], axisPointer: { label: { show: false } } },
      { type: "category", data: ["a"] },
      { type: "value" },
    ],
  });
  expect(option.xAxis).toEqual([
    { type: "category", data: ["a"], axisPointer: { label: { show: false }, snap: true } },
    { type: "category", data: ["a"], axisPointer: { snap: true } },
    { type: "value" },
  ]);
  expect(snapCategoryCrosshair({ xAxis: { type: "category" } }).xAxis).toEqual({
    type: "category",
    axisPointer: { snap: true },
  });
});
