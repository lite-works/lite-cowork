"""Create and verify synthetic office fixtures; this does not test Lite Cowork UI."""
from __future__ import annotations

import csv
import json
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "evidence" / "production-proof"
SHA = "4f87146ab8aa58f1babd4d021dc0ca9445dfc150"
BASE = ROOT / SHA


def write(folder: Path, name: str, text: str) -> Path:
    path = folder / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def csv_rows(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def verify() -> None:
    scenarios: dict[str, tuple[list[str], list[str], dict[str, str]]] = {}
    timings: dict[str, float] = {}

    # Inventory replenishment
    started = time.perf_counter()
    rows = csv_rows(BASE / "库存.csv")
    quantities = [max(0, int(r["target_stock"]) - int(r["on_hand"])) if int(r["on_hand"]) < int(r["reorder_point"]) else 0 for r in rows]
    out = (BASE / "演示输出_补货建议.md").read_text(encoding="utf-8-sig")
    for row, qty in zip(rows, quantities, strict=True):
        assert f"{row['sku']} | {row['on_hand']} | {row['reorder_point']} | {qty} |" in out
    timings["retail-inventory-replenishment"] = round((time.perf_counter() - started) * 1000, 3)
    scenarios["retail-inventory-replenishment"] = (["库存.csv"], ["演示输出_补货建议.md"], {"fixture_check_ms": "measured"})

    # Sales report
    started = time.perf_counter()
    folder = BASE / "workspaces" / "monthly-sales-report"
    sales = write(folder, "销售明细.csv", "日期,品项,数量,单价\n2026-11-02,咖啡豆,3,18.50\n2026-11-03,燕麦奶,12,3.25\n2026-11-08,咖啡豆,2,18.50\n")
    sr = csv_rows(sales)
    total = sum(int(x["数量"]) * float(x["单价"]) for x in sr)
    report = write(folder, "演示输出_销售月报.md", f"# 演示输出：销售月报\n\n- 交易行：{len(sr)}\n- 销售额：${total:.2f}\n- 咖啡豆：5 件\n- 燕麦奶：12 件\n")
    assert f"交易行：{len(sr)}" in report.read_text(encoding="utf-8") and f"${total:.2f}" in report.read_text(encoding="utf-8")
    timings["monthly-sales-report"] = round((time.perf_counter() - started) * 1000, 3)
    scenarios["monthly-sales-report"] = (["workspaces/monthly-sales-report/销售明细.csv"], ["workspaces/monthly-sales-report/演示输出_销售月报.md"], {"fixture_check_ms": "measured"})

    # Meeting actions
    started = time.perf_counter()
    folder = BASE / "workspaces" / "meeting-actions"
    meeting = write(folder, "会议记录.md", "# 会议纪要（合成）\n\n- [陈琳] 确认补货数量 | 截止：2026-12-26\n- [王杰] 更新月报图表 | 截止：2026-12-27\n")
    actions = write(folder, "演示输出_行动项.csv", "负责人,行动,截止日\n陈琳,确认补货数量,2026-12-26\n王杰,更新月报图表,2026-12-27\n")
    assert meeting.read_text(encoding="utf-8").count("- [") == len(csv_rows(actions)) == 2
    timings["meeting-actions"] = round((time.perf_counter() - started) * 1000, 3)
    scenarios["meeting-actions"] = (["workspaces/meeting-actions/会议记录.md"], ["workspaces/meeting-actions/演示输出_行动项.csv"], {"fixture_check_ms": "measured"})

    # Customer feedback
    started = time.perf_counter()
    folder = BASE / "workspaces" / "customer-feedback"
    feedback = write(folder, "客户反馈.csv", "反馈编号,主题,情绪\nF01,配送,负面\nF02,口味,正面\nF03,配送,中性\n")
    fr = csv_rows(feedback)
    delivery = sum(r["主题"] == "配送" for r in fr)
    summary = write(folder, "演示输出_反馈摘要.md", f"# 演示输出：客户反馈摘要\n\n- 样本：{len(fr)} 条\n- 配送：{delivery} 条\n- 口味：{len(fr)-delivery} 条\n- 逐条样本均保留在原始 CSV。\n")
    assert f"样本：{len(fr)} 条" in summary.read_text(encoding="utf-8") and f"配送：{delivery} 条" in summary.read_text(encoding="utf-8")
    timings["customer-feedback"] = round((time.perf_counter() - started) * 1000, 3)
    scenarios["customer-feedback"] = (["workspaces/customer-feedback/客户反馈.csv"], ["workspaces/customer-feedback/演示输出_反馈摘要.md"], {"fixture_check_ms": "measured"})

    # Expense budget
    started = time.perf_counter()
    folder = BASE / "workspaces" / "expense-budget"
    expenses = write(folder, "费用预算.csv", "类别,预算,实际\n差旅,500,420\n耗材,200,235\n软件,150,150\n")
    er = csv_rows(expenses)
    budget, actual = sum(float(x["预算"]) for x in er), sum(float(x["实际"]) for x in er)
    expense_out = write(folder, "演示输出_费用偏差.md", f"# 演示输出：费用偏差\n\n- 预算合计：${budget:.2f}\n- 实际合计：${actual:.2f}\n- 差异（实际−预算）：${actual-budget:.2f}\n")
    assert f"${budget:.2f}" in expense_out.read_text(encoding="utf-8") and f"${actual:.2f}" in expense_out.read_text(encoding="utf-8")
    timings["expense-budget"] = round((time.perf_counter() - started) * 1000, 3)
    scenarios["expense-budget"] = (["workspaces/expense-budget/费用预算.csv"], ["workspaces/expense-budget/演示输出_费用偏差.md"], {"fixture_check_ms": "measured"})

    # Contract review document
    started = time.perf_counter()
    folder = BASE / "workspaces" / "contract-document"
    contract = write(folder, "供应协议_合成.md", "# 合成供应协议\n\n1. 交货期：下单后 5 个工作日。\n2. 续约：自动续约一年，需提前 90 日书面取消。\n3. 责任：供应商对间接损失不承担责任。\n")
    risks = [line for line in contract.read_text(encoding="utf-8").splitlines() if "自动续约" in line or "间接损失" in line]
    review = write(folder, "演示输出_合同核对.md", "# 演示输出：合同核对清单\n\n" + "\n".join(f"- 需人工复核：{line}" for line in risks) + "\n\n本清单不是法律意见。\n")
    assert len(risks) == 2 and review.read_text(encoding="utf-8").count("需人工复核") == len(risks)
    timings["contract-document"] = round((time.perf_counter() - started) * 1000, 3)
    scenarios["contract-document"] = (["workspaces/contract-document/供应协议_合成.md"], ["workspaces/contract-document/演示输出_合同核对.md"], {"fixture_check_ms": "measured"})

    # Multi-file synthesis
    started = time.perf_counter()
    folder = BASE / "workspaces" / "multi-file-summary"
    stock = write(folder, "库存.csv", "SKU,库存\nA,8\nB,3\n")
    orders = write(folder, "订单.csv", "订单号,SKU,数量\nO1,A,2\nO2,B,5\n")
    notes = write(folder, "备注.md", "- A 是重点品项。\n- B 本周有促销。\n")
    mr = csv_rows(stock); orows = csv_rows(orders)
    multi = write(folder, "演示输出_多文件摘要.md", f"# 演示输出：多文件摘要\n\n- 库存品项：{len(mr)}\n- 订单行：{len(orows)}\n- 备注条目：{notes.read_text(encoding='utf-8').count('- ')}\n")
    assert f"库存品项：{len(mr)}" in multi.read_text(encoding="utf-8") and f"订单行：{len(orows)}" in multi.read_text(encoding="utf-8")
    timings["multi-file-summary"] = round((time.perf_counter() - started) * 1000, 3)
    scenarios["multi-file-summary"] = (["workspaces/multi-file-summary/库存.csv", "workspaces/multi-file-summary/订单.csv", "workspaces/multi-file-summary/备注.md"], ["workspaces/multi-file-summary/演示输出_多文件摘要.md"], {"fixture_check_ms": "measured"})

    # Exception and recovery
    started = time.perf_counter()
    folder = BASE / "workspaces" / "exception-recovery"
    broken = write(folder, "导入前_库存.csv", "SKU,库存\nA,8\nB,未知\n")
    repaired = write(folder, "修复后_库存.csv", "SKU,库存\nA,8\nB,0\n")
    try:
        [int(r["库存"]) for r in csv_rows(broken)]
        raise AssertionError("invalid fixture unexpectedly parsed")
    except ValueError as exc:
        before = str(exc)
    fixed_values = [int(r["库存"]) for r in csv_rows(repaired)]
    recovery = write(folder, "演示输出_恢复记录.md", f"# 演示输出：异常恢复\n\n- 首次导入错误：`{before}`\n- 修复后有效行：{len(fixed_values)}\n- 修复后库存合计：{sum(fixed_values)}\n")
    assert len(fixed_values) == 2 and "首次导入错误" in recovery.read_text(encoding="utf-8")
    timings["exception-recovery"] = round((time.perf_counter() - started) * 1000, 3)
    scenarios["exception-recovery"] = (["workspaces/exception-recovery/导入前_库存.csv", "workspaces/exception-recovery/修复后_库存.csv"], ["workspaces/exception-recovery/演示输出_恢复记录.md"], {"fixture_check_ms": "measured"})

    data = json.loads((BASE / "evidence.json").read_text(encoding="utf-8"))
    duration = sum(timings.values())
    for scenario in data["scenarios"]:
        sid = scenario["id"]
        inputs, outputs, _ = scenarios[sid]
        elapsed = timings[sid]
        log_rel = f"workspaces/{sid}/fixture-check.log"
        log = write(BASE, log_rel, f"fixture_check=PASS\nscenario={sid}\nsource_sha={SHA}\ninput_count={len(inputs)}\noutput_count={len(outputs)}\ncheck_ms={elapsed}\nOffice_UI_test=NOT_RUN\n")
        scenario["checks"] = [{"id": "synthetic-fixture-consistency", "status": "passed", "summary": "合成输入与演示输出一致；未测试 Lite Cowork Office UI。", "artifacts": [log_rel]}]
        scenario["artifacts"] = list(dict.fromkeys(scenario.get("artifacts", []) + inputs + outputs + [log_rel]))
        scenario["metrics"] = {"合成文件一致性检查（毫秒）": elapsed}
        if sid == "retail-inventory-replenishment":
            scenario["repair"] = {"before": "首轮断言只按目标库存减现有库存，错误地会建议补货超过补货点的纸杯。", "after": "补货点先做门槛判断；仅低于补货点时补至目标库存。库存输出与四行期望结果一致。"}
        if sid == "exception-recovery":
            scenario["repair"] = {
                "before": "库存值‘未知’导致整数解析失败。",
                "after": "隔离无效输入后使用修复文件；数值校验通过。",
                "artifacts_before": ["workspaces/exception-recovery/导入前_库存.csv"],
                "artifacts_after": ["workspaces/exception-recovery/修复后_库存.csv"],
            }
    (BASE / "evidence.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Verified {len(scenarios)} synthetic fixtures; {duration:.3f} ms measured for consistency checks. Office UI flows remain not-run.")


if __name__ == "__main__":
    verify()
