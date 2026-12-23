"""Create an initial not-run manifest and render a safe local evidence dashboard."""
from __future__ import annotations

import argparse
import html
import json
import re
from pathlib import Path
from urllib.parse import quote

from production_proof_common import evidence_root, resolve_staging_sha

LABELS = {
    "retail-inventory-replenishment": "零售库存与补货",
    "monthly-sales-report": "销售月报",
    "meeting-actions": "会议行动项",
    "customer-feedback": "客户反馈",
    "expense-budget": "费用预算",
    "contract-document": "合同文档",
    "multi-file-summary": "多文件汇总",
    "exception-recovery": "异常恢复",
}
ALLOWED_STATUS = {"not-run", "passed", "failed", "blocked"}
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
FIXTURE_FILES = {
    "retail-inventory-replenishment": ["fixtures/production-proof/retail-inventory-replenishment/库存.csv", "fixtures/production-proof/retail-inventory-replenishment/演示输出_补货建议.md"],
    "monthly-sales-report": ["fixtures/production-proof/monthly-sales-report/销售明细.csv", "fixtures/production-proof/monthly-sales-report/演示输出_销售月报.md"],
    "meeting-actions": ["fixtures/production-proof/meeting-actions/会议记录.md", "fixtures/production-proof/meeting-actions/演示输出_行动项.csv"],
    "customer-feedback": ["fixtures/production-proof/customer-feedback/客户反馈.csv", "fixtures/production-proof/customer-feedback/演示输出_反馈摘要.md"],
    "expense-budget": ["fixtures/production-proof/expense-budget/费用预算.csv", "fixtures/production-proof/expense-budget/演示输出_费用偏差.md"],
    "contract-document": ["fixtures/production-proof/contract-document/供应协议_合成.md", "fixtures/production-proof/contract-document/演示输出_合同核对.md"],
    "multi-file-summary": ["fixtures/production-proof/multi-file-summary/库存.csv", "fixtures/production-proof/multi-file-summary/订单.csv", "fixtures/production-proof/multi-file-summary/备注.md", "fixtures/production-proof/multi-file-summary/演示输出_多文件摘要.md"],
    "exception-recovery": ["fixtures/production-proof/exception-recovery/导入前_库存.csv", "fixtures/production-proof/exception-recovery/修复后_库存.csv", "fixtures/production-proof/exception-recovery/演示输出_恢复记录.md"],
}


def safe_rel(root: Path, raw: str) -> Path | None:
    p = Path(raw)
    if p.is_absolute() or any(part in ("..", "") for part in p.parts):
        return None
    candidate = (root / p).resolve()
    try:
        candidate.relative_to(root.resolve())
    except ValueError:
        return None
    return candidate if candidate.is_file() else None


def valid_evidence_file(path: Path) -> bool:
    try:
        data = path.read_bytes()
    except OSError:
        return False
    suffix = path.suffix.lower()
    if suffix == ".png":
        return data.startswith(b"\x89PNG\r\n\x1a\n")
    if suffix == ".gif":
        return data.startswith((b"GIF87a", b"GIF89a"))
    if suffix == ".log":
        return bool(data.strip())
    return True


def initial_manifest(sha: str) -> dict:
    return {
        "schema_version": 2,
        "staging_sha": sha,
        "source": "origin/staging or explicitly verified Git commit",
        "scenarios": [
            {
                "id": sid,
                "status": "not-run",
                "checks": [],
                "failures": [],
                "gaps": ["Lite Cowork Office UI 与真实办公实操尚未运行。"],
                "artifacts": FIXTURE_FILES[sid],
            }
            for sid in LABELS
        ],
    }


def ensure_manifest(repo_root: Path, sha: str) -> Path:
    folder = evidence_root(repo_root) / sha
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / "evidence.json"
    try:
        with path.open("x", encoding="utf-8") as f:
            json.dump(initial_manifest(sha), f, ensure_ascii=False, indent=2)
            f.write("\n")
    except FileExistsError:
        try:
            existing = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"Existing evidence is unreadable; preserved without changes: {path}") from exc
        if not isinstance(existing, dict) or existing.get("staging_sha") != sha:
            raise ValueError(f"Existing evidence SHA mismatch; preserved without changes: {path}")
    return path


def link_list(repo_root: Path, raw_files) -> str:
    links = []
    if isinstance(raw_files, list):
        for raw in raw_files:
            if isinstance(raw, str):
                path = safe_rel(repo_root, raw)
                if path is not None:
                    rel_path = path.relative_to(repo_root.resolve()).as_posix()
                    href = quote(rel_path, safe="/")
                    label = "检查日志" if path.suffix.lower() == ".log" else path.name
                    links.append(f'<a href="{href}" title="{html.escape(rel_path, quote=True)}">{html.escape(label)}</a>')
    return " · ".join(links)


def fixture_runs(manifest_path: Path, sha: str) -> dict[str, list[dict]]:
    result: dict[str, list[dict]] = {sid: [] for sid in LABELS}
    run_root = manifest_path.parent / "fixture-checks"
    if not run_root.is_dir():
        return result
    for path in sorted(run_root.glob("*/run.json")):
        try:
            run = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, json.JSONDecodeError):
            continue
        if run.get("staging_sha") != sha or not isinstance(run.get("scenarios"), list):
            continue
        for item in run["scenarios"]:
            if isinstance(item, dict) and item.get("id") in result:
                item = dict(item)
                item["run_id"] = run.get("run_id", path.parent.name)
                result[item["id"]].append(item)
    return result


def render(repo_root: Path) -> str:
    sections: list[str] = []
    totals = {"passed": 0, "failed": 0, "untested": 0}
    for manifest_path in sorted(evidence_root(repo_root).glob("*/evidence.json")):
        try:
            data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
        except (OSError, json.JSONDecodeError):
            continue
        sha = data.get("staging_sha")
        if not isinstance(sha, str) or not SHA_RE.fullmatch(sha) or manifest_path.parent.name != sha:
            continue
        scenarios = data.get("scenarios")
        if not isinstance(scenarios, list):
            continue
        runs = fixture_runs(manifest_path, sha)
        cards = []
        for item in scenarios:
            if not isinstance(item, dict):
                continue
            name = item.get("id", "")
            declared = item.get("status", "not-run")
            if name not in LABELS or declared not in ALLOWED_STATUS:
                continue
            artifacts = link_list(repo_root, item.get("artifacts", []))
            checks = item.get("checks", []) if isinstance(item.get("checks", []), list) else []
            entries = [("清单检查", c) for c in checks]
            entries.extend(("合成文件自检", c) for c in runs.get(name, []))
            check_html = []
            for origin, check in entries:
                if isinstance(check, str):
                    check_html.append(f"<li>{html.escape(check)}</li>")
                    continue
                if not isinstance(check, dict):
                    continue
                check_status = check.get("status", "not-run")
                check_artifacts = check.get("artifacts", [])
                if check_status == "passed":
                    has_log = any(
                        isinstance(raw, str)
                        and Path(raw).suffix.lower() == ".log"
                        and (p := safe_rel(repo_root, raw)) is not None
                        and valid_evidence_file(p)
                        for raw in check_artifacts
                    )
                    if not has_log or check.get("failures") or check.get("gaps"):
                        check_status = "blocked"
                if check_status not in ALLOWED_STATUS:
                    check_status = "blocked"
                badge = {"passed": "通过", "failed": "失败", "blocked": "受阻", "not-run": "未运行"}[check_status]
                summary = html.escape(str(check.get("summary", "无说明")))
                urls = link_list(repo_root, check_artifacts)
                check_html.append(f"<li><strong>{badge}</strong>（{html.escape(origin)}）— {summary}{(' · ' + urls) if urls else ''}</li>")
            check_section = f'<details open><summary>已测子项（{len(entries)}）</summary><ul>{"".join(check_html) or "<li>无记录</li>"}</ul></details>' if entries else ""
            status = declared
            missing = set()
            if declared == "passed":
                valid = [safe_rel(repo_root, x) for x in item.get("artifacts", []) if isinstance(x, str)]
                suffixes = {p.suffix.lower() for p in valid if p and valid_evidence_file(p)}
                missing = {".png", ".gif", ".log"} - suffixes
                if item.get("failures") or item.get("gaps") or missing or not checks:
                    status = "blocked"
            totals["passed" if status == "passed" else "failed" if status == "failed" else "untested"] += 1
            label = {"not-run": "未运行", "passed": "通过", "failed": "失败", "blocked": "受阻"}[status]
            gaps = list(item.get("gaps", [])) if isinstance(item.get("gaps", []), list) else ["缺口字段无效"]
            if status == "blocked":
                if missing:
                    gaps.append("缺少有效 PNG、GIF、日志证据：" + "、".join(sorted(x[1:].upper() for x in missing)))
                if not checks:
                    gaps.append("缺少检查记录")
            repair = item.get("repair", {}) if isinstance(item.get("repair", {}), dict) else {}
            metrics = item.get("metrics", {}) if isinstance(item.get("metrics", {}), dict) else {}
            latest_runs = runs.get(name, [])
            if latest_runs:
                latest = latest_runs[-1]
                if not repair and isinstance(latest.get("repair"), dict):
                    repair = latest["repair"]
                if not metrics and isinstance(latest.get("metrics"), dict):
                    metrics = latest["metrics"]
            repair_html = ""
            if repair:
                before = link_list(repo_root, repair.get("artifacts_before", []))
                after = link_list(repo_root, repair.get("artifacts_after", []))
                repair_html = f'<h4>修复前后</h4><p>前：{html.escape(str(repair.get("before", "无")))} {before}</p><p>后：{html.escape(str(repair.get("after", "无")))} {after}</p>'
            metric_html = f'<h4>性能</h4><ul>{"".join(f"<li>{html.escape(str(k))}：{html.escape(str(v))}</li>" for k, v in metrics.items())}</ul>' if metrics else ""
            def list_html(values):
                return "".join(f"<li>{html.escape(str(x))}</li>" for x in values) or "<li>无记录</li>"
            cards.append(f'<article class="card {status}"><h3>{html.escape(LABELS[name])}</h3><p class="status">{label}</p>{check_section}{repair_html}{metric_html}<h4>失败</h4><ul>{list_html(item.get("failures", []))}</ul><h4>缺口</h4><ul>{list_html(gaps)}</ul><h4>文件</h4><ul>{("<li>暂无文件</li>" if not artifacts else "<li>" + artifacts.replace(" · ", "</li><li>") + "</li>")}</ul></article>')
        manifest_rel = manifest_path.relative_to(repo_root.resolve()).as_posix()
        sections.append(f'<section><h2>Staging 基线 <code>{sha}</code></h2><p>证据清单：<a href="{quote(manifest_rel, safe="/")}" title="{html.escape(manifest_rel, quote=True)}">evidence.json</a></p><div class="grid">{"".join(cards)}</div></section>')
    content = "".join(sections) or "<p>没有有效的证据清单；不会报告任何场景通过。</p>"
    summary = f'<p class="summary">通过：{totals["passed"]}　失败：{totals["failed"]}　未测：{totals["untested"]}</p>'
    return f'''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Lite Cowork 质量证据</title><style>body{{font:16px system-ui,sans-serif;max-width:1200px;margin:2rem auto;padding:0 1rem;color:#17212b;background:#f5f7fa}}h1{{margin-bottom:.3rem}}.note{{color:#394b59}}.summary{{font-size:1.1rem;font-weight:700}}.grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1rem}}.card{{background:white;border:1px solid #cbd5df;border-left:6px solid #788897;border-radius:8px;padding:1rem;overflow-wrap:anywhere}}.passed{{border-left-color:#17803d}}.failed{{border-left-color:#b42318}}.blocked{{border-left-color:#b66a00}}.not-run{{border-left-color:#788897}}.status{{font-weight:700}}li{{margin:.25rem 0}}a{{color:#0759a5}}</style><h1>Lite Cowork 质量证据</h1><p class="note">清单仅作输入；通过状态要求有效 PNG、GIF、非空日志齐全，且没有失败或缺口。缺失或不安全的文件路径会被省略。本页不验证底层测试是否真实执行。</p>{summary}{content}</html>'''


def main() -> int:
    parser = argparse.ArgumentParser(description="生成按 staging SHA 隔离的本地质量证据页")
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--staging-sha", help="完整 SHA 或 Git ref；省略时取 origin/staging")
    args = parser.parse_args()
    repo_root = args.repo_root.resolve()
    try:
        sha = resolve_staging_sha(repo_root, args.staging_sha)
        manifest = ensure_manifest(repo_root, sha)
    except ValueError as exc:
        parser.error(str(exc))
    output_root = evidence_root(repo_root).resolve()
    output_root.mkdir(parents=True, exist_ok=True)
    output = output_root / "index.html"
    output.write_text(render(repo_root), encoding="utf-8")
    print(f"staging_sha={sha}\nmanifest={manifest}\ndashboard={output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
