import { test } from "node:test";
import assert from "node:assert/strict";
import { jobs, inspect } from "./src/workSamples.ts";
test("Compare only equal units and dates", () => {
  assert.deepEqual(inspect(0, jobs[0].rows).labels, [
    "可比",
    "最低价",
    "无同口径报价",
  ]);
});
test("Edited quantity and duplicates", () => {
  const rows = structuredClone(jobs[1].rows);
  rows[0][3] = "17";
  assert.deepEqual(inspect(1, rows).labels, [
    "待录入",
    "待录入",
    "重复",
    "资料不全",
  ]);
  assert.equal(rows[0][3], "17");
});
test("Duplicate receipt, invalid date and ambiguous totals", () => {
  assert.equal(inspect(2, jobs[2].rows).summary, "合计 ¥40.50");
  assert.deepEqual(
    inspect(2, [
      ["A", "X", "2026-02-29", "10"],
      ["B", "X", "2026-01-01", "10.015"],
    ]).labels,
    ["日期待核", "数字待核"],
  );
});
test("Reject both sides of conflicting receipts in either order", () => {
  const rows = [
    ["A", "X", "2026-01-01", "1"],
    ["A", "X", "2026-01-01", "2"],
  ];
  for (const input of [rows, rows.slice().reverse()]) {
    const result = inspect(2, input);
    assert.deepEqual(result.labels, ["编号冲突", "编号冲突"]);
    assert.equal(result.summary, "合计 ¥0.00");
  }
});
