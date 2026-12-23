from __future__ import annotations

import argparse
import html
import json
import re
from pathlib import Path
from urllib.parse import quote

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
SCENARIOS = (
    "retail-inventory-replenishment",
    "monthly-sales-report",
    "meeting-actions",
    "customer-feedback",
    "expense-budget",
    "contract-document",
    "multi-file-summary",
    "exception-recovery",
)
ALLOWED_STATUS = {"not-run", "passed", "failed", "blocked"}
REQUIRED_EVIDENCE_SUFFIXES = {".png", ".gif", ".log"}
SHA_RE = re.compile(r"^[0-9a-f]{40}$")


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
    """Check basic file signatures so renamed or empty files cannot satisfy the gate."""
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


def render(root: Path) -> str:
    sections: list[str] = []
    totals = {"passed": 0, "failed": 0, "untested": 0}
    for manifest_path in sorted(root.glob("*/evidence.json")):
        try:
            data = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        sha = data.get("staging_sha")
        if not isinstance(sha, str) or not SHA_RE.fullmatch(sha) or manifest_path.parent.name != sha:
            continue
        scenarios = data.get("scenarios")
        if not isinstance(scenarios, list):
            continue
        cards = []
        for item in scenarios:
            if not isinstance(item, dict):
                continue
            name = item.get("id", "")
            status = item.get("status", "not-run")
            if name not in SCENARIOS or status not in ALLOWED_STATUS:
                continue
            artifacts = []
            valid_artifacts: list[Path] = []
            for artifact in item.get("artifacts", []):
                if not isinstance(artifact, str):
                    continue
                file_path = safe_rel(manifest_path.parent, artifact)
                if file_path is not None:
                    if valid_evidence_file(file_path):
                        valid_artifacts.append(file_path)
                    rel = file_path.relative_to(root.resolve()).as_posix()
                    artifacts.append(f'<li><a href="{quote(rel, safe="/")}">{html.escape(artifact)}</a></li>')
            checks = item.get("checks", [])
            failures = item.get("failures", [])
            gaps = item.get("gaps", [])
            if not isinstance(gaps, list):
                gaps = ["缺口字段无效"]
            status = item.get("status", "not-run")
            if status == "passed":
                present = {p.suffix.lower() for p in valid_artifacts}
                missing = REQUIRED_EVIDENCE_SUFFIXES - present
                no_checks = not isinstance(checks, list) or not checks
                invalid_check = no_checks
                if isinstance(checks, list):
                    for check in checks:
                        if not isinstance(check, dict) or check.get("status") != "passed":
                            invalid_check = True
                            continue
                        log_ok = any(
                            isinstance(raw, str)
                            and Path(raw).suffix.lower() == ".log"
                            and (cp := safe_rel(manifest_path.parent, raw)) is not None
                            and valid_evidence_file(cp)
                            for raw in check.get("artifacts", [])
                        )
                        if not log_ok:
                            invalid_check = True
                if failures or gaps or missing or invalid_check:
                    gaps = list(gaps) + (["存在未解决失败项"] if failures else [])
                    if invalid_check:
                        gaps.append("检查记录缺失、未通过或缺有效日志")
                    if missing:
                        gaps.append("缺少有效 PNG、GIF、日志证据：" + "、".join(sorted(x[1:].upper() for x in missing)))
                    status = "blocked"
            totals["passed" if status == "passed" else "failed" if status == "failed" else "untested"] += 1
            def list_text(values):
                if not isinstance(values, list):
                    return "<li>证据字段无效</li>"
                return "".join(f"<li>{html.escape(str(x))}</li>" for x in values) or "<li>无记录</li>"
            labels = {"not-run": "未运行", "passed": "通过", "failed": "失败", "blocked": "受阻"}
            rendered_checks = []
            if isinstance(checks, list):
                for check in checks:
                    if isinstance(check, str):
                        rendered_checks.append(f"<li>{html.escape(check)}</li>")
                    elif isinstance(check, dict):
                        cstatus = check.get("status", "not-run")
                        summary = html.escape(str(check.get("summary", "无说明")))
                        links = []
                        for raw in check.get("artifacts", []):
                            if isinstance(raw, str):
                                cp = safe_rel(manifest_path.parent, raw)
                                if cp is not None:
                                    crel = quote(cp.relative_to(root.resolve()).as_posix(), safe="/")
                                    links.append(f'<a href="{crel}">{html.escape(raw)}</a>')
                        if cstatus == "passed" and not any(Path(str(x)).suffix.lower() == ".log" and safe_rel(manifest_path.parent, str(x)) and valid_evidence_file(safe_rel(manifest_path.parent, str(x))) for x in check.get("artifacts", []) if isinstance(x, str)):
                            cstatus = "blocked"
                        cstatus = cstatus if cstatus in ALLOWED_STATUS else "blocked"
                        rendered_checks.append(f'<li><strong>{labels[cstatus]}</strong> — {summary}{(" · " + " · ".join(links)) if links else ""}</li>')
            check_section = f'<details open><summary>已测子项（{len(checks) if isinstance(checks, list) else 0}）</summary><ul>{"".join(rendered_checks) or "<li>无记录</li>"}</ul></details>' if isinstance(checks, list) and checks else ""
            repair = item.get("repair", {})
            repair_section = ""
            if isinstance(repair, dict) and (repair.get("before") or repair.get("after")):
                def repair_links(key: str) -> str:
                    links = []
                    raw_files = repair.get(key, [])
                    if isinstance(raw_files, list):
                        for raw in raw_files:
                            if isinstance(raw, str):
                                rp = safe_rel(manifest_path.parent, raw)
                                if rp is not None:
                                    rr = quote(rp.relative_to(root.resolve()).as_posix(), safe="/")
                                    links.append(f'<a href="{rr}">{html.escape(raw)}</a>')
                    return " · ".join(links)
                before_links = repair_links("artifacts_before")
                after_links = repair_links("artifacts_after")
                repair_section = f'<h4>修复前后</h4><p>前：{html.escape(str(repair.get("before", "无")))} {before_links}</p><p>后：{html.escape(str(repair.get("after", "无")))} {after_links}</p>'
            metrics = item.get("metrics", {})
            metrics_section = f'<h4>性能</h4><ul>{list_text([f"{k}: {v}" for k, v in metrics.items()])}</ul>' if isinstance(metrics, dict) and metrics else ""
            cards.append(f'<article class="card {html.escape(status)}"><h3>{html.escape(LABELS[name])}</h3><p class="status">{labels[status]}</p>{check_section}{repair_section}{metrics_section}<h4>失败</h4><ul>{list_text(failures)}</ul><h4>缺口</h4><ul>{list_text(gaps)}</ul><h4>文件</h4><ul>{"".join(artifacts) or "<li>暂无文件</li>"}</ul></article>')
        manifest_rel = quote(manifest_path.relative_to(root.resolve()).as_posix(), safe="/")
        sections.append(f'<section><h2>Staging 基线 <code>{sha}</code></h2><p>证据清单：<a href="{manifest_rel}">evidence.json</a></p><div class="grid">{"".join(cards)}</div></section>')
    content = "".join(sections) or "<p>没有有效的证据清单；不会报告任何场景通过。</p>"
    summary = f'<p class="summary">通过：{totals["passed"]}　失败：{totals["failed"]}　未测：{totals["untested"]}</p>'
    return f'''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Lite Cowork 质量证据</title><style>body{{font:16px system-ui,sans-serif;max-width:1200px;margin:2rem auto;padding:0 1rem;color:#17212b;background:#f5f7fa}}h1{{margin-bottom:.3rem}}.note{{color:#394b59}}.summary{{font-size:1.1rem;font-weight:700}}.grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1rem}}.card{{background:white;border:1px solid #cbd5df;border-left:6px solid #788897;border-radius:8px;padding:1rem;overflow-wrap:anywhere}}.passed{{border-left-color:#17803d}}.failed{{border-left-color:#b42318}}.blocked{{border-left-color:#b66a00}}.not-run{{border-left-color:#788897}}.status{{font-weight:700}}li{{margin:.25rem 0}}a{{color:#0759a5}}</style><h1>Lite Cowork 质量证据</h1><p class="note">清单仅作输入；通过状态要求有效 PNG、GIF、非空日志齐全，且没有失败或缺口。缺失或不安全的文件路径会被省略。本页不验证底层测试是否真实执行。</p>{summary}{content}</html>'''


def main() -> int:
    parser = argparse.ArgumentParser(description="生成可本地浏览的质量证据页")
    parser.add_argument("evidence_root", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    root = args.evidence_root.resolve()
    if not root.is_dir():
        parser.error("evidence_root must be an existing directory")
    output = args.output.resolve() if args.output else root / "index.html"
    try:
        output.relative_to(root)
    except ValueError:
        parser.error("output must stay within evidence_root")
    output.write_text(render(root), encoding="utf-8")
    print(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

