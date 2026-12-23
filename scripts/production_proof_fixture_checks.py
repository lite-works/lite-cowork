"""Verify committed synthetic office fixtures and append an immutable run record."""
from __future__ import annotations

import argparse
import csv
import json
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path

from production_proof_common import evidence_root, resolve_staging_sha

REPO_ROOT = Path(__file__).resolve().parents[1]
FIXTURES = REPO_ROOT / "fixtures" / "production-proof"


def text(path: Path) -> str:
    return path.read_text(encoding="utf-8-sig")


def csv_rows(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def rel(path: Path) -> str:
    return path.resolve().relative_to(REPO_ROOT.resolve()).as_posix()


def verify_retail() -> dict:
    folder = FIXTURES / "retail-inventory-replenishment"
    rows = csv_rows(folder / "库存.csv")
    output = text(folder / "演示输出_补货建议.md")
    for row in rows:
        qty = max(0, int(row["target_stock"]) - int(row["on_hand"])) if int(row["on_hand"]) < int(row["reorder_point"]) else 0
        assert f"{row['sku']} | {row['on_hand']} | {row['reorder_point']} | {qty} |" in output, f"{row['sku']} replenishment row differs"
    return {"summary": f"已按补货点门槛核对 {len(rows)} 个 SKU。", "inputs": [rel(folder / "库存.csv")], "outputs": [rel(folder / "演示输出_补货建议.md")], "repair": {"before": "初始断言未包含补货点门槛，会把库存高于补货点的纸杯误算为 190。", "after": "仅低于补货点时补至目标库存；4 个 SKU 与样例输出一致。"}}


def verify_sales() -> dict:
    folder = FIXTURES / "monthly-sales-report"
    rows = csv_rows(folder / "销售明细.csv")
    total = sum(int(x["数量"]) * float(x["单价"]) for x in rows)
    output = text(folder / "演示输出_销售月报.md")
    assert f"交易行：{len(rows)}" in output and f"${total:.2f}" in output
    return {"summary": f"核对 {len(rows)} 行销售与合计 ${total:.2f}。", "inputs": [rel(folder / "销售明细.csv")], "outputs": [rel(folder / "演示输出_销售月报.md")]}


def verify_meeting() -> dict:
    folder = FIXTURES / "meeting-actions"
    meeting = text(folder / "会议记录.md")
    output = folder / "演示输出_行动项.csv"
    rows = csv_rows(output)
    assert meeting.count("- [") == len(rows) == 2
    assert all(row["负责人"] in meeting and row["行动"] in meeting and row["截止日"] in meeting for row in rows)
    return {"summary": f"核对 {len(rows)} 条会议行动及负责人/截止日。", "inputs": [rel(folder / "会议记录.md")], "outputs": [rel(output)]}


def verify_feedback() -> dict:
    folder = FIXTURES / "customer-feedback"
    rows = csv_rows(folder / "客户反馈.csv")
    delivery = sum(row["主题"] == "配送" for row in rows)
    output = text(folder / "演示输出_反馈摘要.md")
    assert f"样本：{len(rows)} 条" in output and f"配送：{delivery} 条" in output
    return {"summary": f"核对 {len(rows)} 条反馈及配送主题计数 {delivery}。", "inputs": [rel(folder / "客户反馈.csv")], "outputs": [rel(folder / "演示输出_反馈摘要.md")]}


def verify_expense() -> dict:
    folder = FIXTURES / "expense-budget"
    rows = csv_rows(folder / "费用预算.csv")
    budget = sum(float(row["预算"]) for row in rows)
    actual = sum(float(row["实际"]) for row in rows)
    output = text(folder / "演示输出_费用偏差.md")
    assert f"${budget:.2f}" in output and f"${actual:.2f}" in output and f"${actual-budget:.2f}" in output
    return {"summary": f"核对预算 ${budget:.2f}、实际 ${actual:.2f} 与差额。", "inputs": [rel(folder / "费用预算.csv")], "outputs": [rel(folder / "演示输出_费用偏差.md")]}


def verify_contract() -> dict:
    folder = FIXTURES / "contract-document"
    contract = text(folder / "供应协议_合成.md")
    output = text(folder / "演示输出_合同核对.md")
    flagged = [line for line in contract.splitlines() if "自动续约" in line or "间接损失" in line]
    assert len(flagged) == 2 and all(line in output for line in flagged) and "不是法律意见" in output
    return {"summary": f"核对 {len(flagged)} 个标记条款及非法律意见说明。", "inputs": [rel(folder / "供应协议_合成.md")], "outputs": [rel(folder / "演示输出_合同核对.md")]}


def verify_multi_file() -> dict:
    folder = FIXTURES / "multi-file-summary"
    stock, orders = csv_rows(folder / "库存.csv"), csv_rows(folder / "订单.csv")
    notes = text(folder / "备注.md")
    output = text(folder / "演示输出_多文件摘要.md")
    assert f"库存品项：{len(stock)}" in output and f"订单行：{len(orders)}" in output
    assert f"备注条目：{notes.count('- ')}" in output
    return {"summary": f"核对库存 {len(stock)} 项、订单 {len(orders)} 行与备注条数。", "inputs": [rel(folder / "库存.csv"), rel(folder / "订单.csv"), rel(folder / "备注.md")], "outputs": [rel(folder / "演示输出_多文件摘要.md")]}


def verify_recovery() -> dict:
    folder = FIXTURES / "exception-recovery"
    before, after = folder / "导入前_库存.csv", folder / "修复后_库存.csv"
    try:
        [int(row["库存"]) for row in csv_rows(before)]
        raise AssertionError("invalid fixture unexpectedly parsed")
    except ValueError:
        pass
    values = [int(row["库存"]) for row in csv_rows(after)]
    output = text(folder / "演示输出_恢复记录.md")
    assert len(values) == 2 and f"修复后有效行：{len(values)}" in output and f"修复后库存合计：{sum(values)}" in output
    return {"summary": "确认错误输入会失败，修复文件可校验并匹配恢复记录。", "inputs": [rel(before), rel(after)], "outputs": [rel(folder / "演示输出_恢复记录.md")], "repair": {"before": "库存值‘未知’导致整数解析失败。", "after": "隔离无效输入后使用修复文件；数值校验通过。", "artifacts_before": [rel(before)], "artifacts_after": [rel(after)]}}


SCENARIOS = [
    ("retail-inventory-replenishment", verify_retail),
    ("monthly-sales-report", verify_sales),
    ("meeting-actions", verify_meeting),
    ("customer-feedback", verify_feedback),
    ("expense-budget", verify_expense),
    ("contract-document", verify_contract),
    ("multi-file-summary", verify_multi_file),
    ("exception-recovery", verify_recovery),
]


def main() -> int:
    parser = argparse.ArgumentParser(description="验证合成办公样例并追加独立运行记录")
    parser.add_argument("--staging-sha", help="完整 SHA 或 Git ref；省略时使用 origin/staging")
    args = parser.parse_args()
    try:
        sha = resolve_staging_sha(REPO_ROOT, args.staging_sha)
    except ValueError as exc:
        parser.error(str(exc))
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ") + "-" + uuid.uuid4().hex[:8]
    run_dir = evidence_root(REPO_ROOT) / sha / "fixture-checks" / run_id
    run_dir.mkdir(parents=True, exist_ok=False)
    records = []
    failed = False
    for sid, function in SCENARIOS:
        started = time.perf_counter()
        try:
            result = function()
            status = "passed"
            failures = []
            trace = ""
        except Exception as exc:
            result = {"summary": "合成文件一致性检查失败。", "inputs": [], "outputs": []}
            status = "failed"
            failures = [f"{type(exc).__name__}: {exc}"]
            trace = traceback.format_exc()
            failed = True
        elapsed = round((time.perf_counter() - started) * 1000, 3)
        log_path = run_dir / f"{sid}.log"
        log = f"fixture_check={status.upper()}\nscenario={sid}\nsource_sha={sha}\nsummary={result['summary']}\ncheck_ms={elapsed}\nOffice_UI_test=NOT_RUN\n"
        log_path.write_text(log + trace, encoding="utf-8")
        records.append({
            "id": sid,
            "status": status,
            "summary": result["summary"] + " 仅为本地合成文件一致性检查；未测试 Lite Cowork Office UI。",
            "artifacts": result.get("inputs", []) + result.get("outputs", []) + [rel(log_path)],
            "metrics": {"合成文件一致性检查（毫秒）": elapsed},
            "failures": failures,
            **({"repair": result["repair"]} if "repair" in result else {}),
        })
    run = {"schema_version": 1, "run_id": run_id, "created_utc": datetime.now(timezone.utc).isoformat(), "staging_sha": sha, "scenarios": records}
    run_path = run_dir / "run.json"
    with run_path.open("x", encoding="utf-8") as f:
        json.dump(run, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"fixture checks {'failed' if failed else 'passed'}: {len(records)} scenarios; staging_sha={sha}; immutable_run={rel(run_path)}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
