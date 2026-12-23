export const jobs = [
  {
    role: "市场调查员",
    action: "比较供应商报价",
    fields: ["供应商", "商品", "单位", "单价", "日期"],
    rows: [
      ["澄海", "保温杯", "个", "39", "2026-12-01"],
      ["青禾", "保温杯", "个", "36", "2026-12-01"],
      ["南山", "保温杯", "箱", "260", "2026-12-01"],
    ],
  },
  {
    role: "办公室文员",
    action: "核对客户询价",
    fields: ["询价单号", "客户", "商品", "数量"],
    rows: [
      ["Q101", "青禾", "保温杯", "12"],
      ["Q103", "澄海", "保温杯", "3"],
      ["Q103", "澄海", "保温杯", "3"],
      ["Q102", "南山", "", "4"],
    ],
  },
  {
    role: "财务助理",
    action: "汇总报销票据",
    fields: ["票号", "商家", "日期", "金额"],
    rows: [
      ["F201", "青禾", "2026-12-01", "25.60"],
      ["F202", "南山", "2026-12-02", "14.90"],
      ["F201", "青禾", "2026-12-01", "25.60"],
    ],
  },
];
export function inspect(job: number, rows: string[][]) {
  const seen = new Map<string, string>(),
    prices = new Map<string, number>();
  const conflicts = new Set<string>();
  rows.forEach((row) => {
    const values = row.map((v) => v.trim()),
      [id, name, detail, , date] = values;
    const key =
      job === 0
        ? JSON.stringify([id, JSON.stringify([name, detail, date])])
        : id;
    if (id && seen.has(key) && seen.get(key) !== JSON.stringify(values))
      conflicts.add(key);
    seen.set(key, JSON.stringify(values));
  });
  seen.clear();
  let cents = 0;
  const checked = rows.map((row) => {
    const values = row.map((v) => v.trim());
    const [id, name, detail, num, date] = values;
    const group = JSON.stringify([name, detail, date]);
    const key = job === 0 ? JSON.stringify([id, group]) : id;
    const amount = Number(
      (num ?? "").split(".")[0] +
        ((num ?? "").split(".")[1] ?? "").padEnd(2, "0"),
    );
    let issue = "";
    if (values.length !== jobs[job].fields.length || values.some((v) => !v))
      issue = "资料不全";
    else if (
      !(job === 1 ? /^[1-9]\d*$/ : /^\d+(\.\d{1,2})?$/).test(num) ||
      !Number.isSafeInteger(amount) ||
      amount <= 0
    )
      issue = "数字待核";
    else if (job !== 1 && !validDate(job === 0 ? date : detail))
      issue = "日期待核";
    else if (conflicts.has(key)) issue = "编号冲突";
    else if (seen.has(key)) issue = "重复";
    else {
      seen.set(key, JSON.stringify(values));
      if (job === 0)
        prices.set(group, Math.min(prices.get(group) ?? Infinity, amount));
      if (job === 2) cents += amount;
    }
    return { group, amount, issue };
  });
  if (!Number.isSafeInteger(cents)) throw Error("合计超出可精确计算的范围");
  const counts = new Map<string, number>();
  checked.forEach((r) => {
    if (!r.issue) counts.set(r.group, (counts.get(r.group) ?? 0) + 1);
  });
  const labels = checked.map(
    (r) =>
      r.issue ||
      (job === 1
        ? "待录入"
        : job === 2
          ? "已计入"
          : counts.get(r.group) === 1
            ? "无同口径报价"
            : r.amount === prices.get(r.group)
              ? "最低价"
              : "可比"),
  );
  return {
    labels,
    summary:
      job === 2
        ? "合计 ¥" + (cents / 100).toFixed(2)
        : job === 1
          ? labels.filter((x) => x === "待录入").length + " 条待录入"
          : prices.size + " 组报价（同商品、单位和日期）",
  };
}
function validDate(s: string) {
  const d = new Date(s);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    Number.isFinite(+d) &&
    d.toISOString().slice(0, 10) === s
  );
}
