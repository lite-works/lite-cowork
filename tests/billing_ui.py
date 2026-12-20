"""Narrow Playwright regression for the task billing disclosure.

The test serves the built web UI (web/dist) from a local mock host that
answers the API endpoints with synthetic task state and SSE events only.
No provider is contacted, no credential is used and no UI source is edited.
"""

from __future__ import annotations

import argparse
import hashlib
import re
import json
import shutil
import socket
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

TASK_BILLING = "task-billing-disclosure"
TASK_PLAIN = "task-without-billing"
TASK_CLAUDE = "task-claude-tool-activity"

# Synthetic billing state. Call 1 and 2 carry known costs, call 3 has none.
STATE_BILLING = [
    {"call": 1, "costUsd": "0.0042", "generationId": "gen-state-1"},
    {"call": 2, "costUsd": "0.0008", "generationId": "gen-state-2"},
    {"call": 3, "generationId": "gen-state-3"},
]

# The stream repeats call 1 (must be deduplicated) and carries a malformed
# billing payload (must be ignored).
EVENTS_BILLING = [
    {"seq": 1, "type": "billing", "text": '{"call":1,"costUsd":"0.9999","generationId":"gen-duplicate"}'},
    {"seq": 2, "type": "billing", "text": "{not-json"},
]
EVENTS_PLAIN: list[dict] = []

# Synthetic Claude task: an assistant answer, 20 tool calls and an applied status.
STATE_CLAUDE = [
    {"call": 1, "costUsd": "0.0110", "generationId": "gen-claude-1"},
    {"call": 2, "costUsd": "0.0065", "generationId": "gen-claude-2"},
    {"call": 3, "generationId": "gen-claude-3"},
]

CLAUDE_TOOL_NAMES = [
    "Read notes.md",
    "Grep 'pending' in notes.md",
    "Read src/app.tsx",
    "List files in workspace",
    "Read package.json",
    "Search for 'TODO'",
    "Read web/src/styles.css",
    "Edit notes.md",
    "Read tests/editing.py",
    "Glob **/*.docx",
    "Read web/src/App.tsx",
    "Grep 'apply' in internal",
    "Read internal/server/store.go",
    "Read go.mod",
    "List workspace folders",
    "Read demo/data.csv",
    "Grep 'QA-' in tests",
    "Read web/src/viewers/OfficeEditor.tsx",
    "Read installer/build.ps1",
    "Summarize changes",
]

EVENTS_CLAUDE = (
    [
        {"seq": index + 1, "type": "tool", "text": name}
        for index, name in enumerate(CLAUDE_TOOL_NAMES)
    ]
    + [
        {"seq": 21, "type": "text", "text": "Claude 已完成本地修改并应用。\n\n- 更新了 `notes.md` 中的待定项\n- 校验了 20 次工具调用\n- 没有请求任何远程接口"},
        {"seq": 22, "type": "status", "text": "applied"},
        {"seq": 23, "type": "billing", "text": '{"call":1,"costUsd":"0.0110","generationId":"gen-claude-1"}'},
    ]
)


EXPECTED_AMOUNT = "$0.0050"
EXPECTED_META = "2 cost reported · 1 unconfirmed · 3 calls"
EXPECTED_SUMMARY_ZH = "AI 用量 已报告费用 $0.0050"
EXPECTED_META_ZH = "2 已计费 · 1 待确认 · 3 次调用"


def app_state() -> dict:
    return {
        "local": True,
        "ready": True,
        "docker": False,
        "models": {"claude": "claude-test", "codex": "codex-test"},
        "workspaces": [{"id": "ws-billing", "name": "Billing Workspace"}],
        "skills": [],
        "tasks": [
            {
                "id": TASK_BILLING,
                "workspace": "ws-billing",
                "prompt": "Billing disclosure regression task",
                "engine": "codex",
                "status": "done",
                "created": "2026-12-17T00:00:00Z",
                "changes": [],
                "billing": STATE_BILLING,
            },
            {
                "id": TASK_CLAUDE,
                "workspace": "ws-billing",
                "prompt": "Claude tool activity regression task",
                "engine": "claude",
                "status": "applied",
                "created": "2026-12-17T00:00:02Z",
                "changes": [],
                "billing": STATE_CLAUDE,
            },
            {
                "id": TASK_PLAIN,
                "workspace": "ws-billing",
                "prompt": "Task without billing records",
                "engine": "codex",
                "status": "done",
                "created": "2026-12-17T00:00:01Z",
                "changes": [],
            },
        ],
        "settings": {
            "provider": "openai",
            "baseUrl": "http://127.0.0.1:9/v1",
            "model": "codex-test",
            "protocol": "chat",
        },
    }


class MockHost(SimpleHTTPRequestHandler):
    """Static host for the built UI plus a synthetic local API."""

    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A002 - stdlib signature
        return

    def send_json(self, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def stream_events(self, task_id: str) -> None:
        if task_id == TASK_BILLING:
            events = EVENTS_BILLING
        elif task_id == TASK_CLAUDE:
            events = EVENTS_CLAUDE
        else:
            events = EVENTS_PLAIN
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            for event in events:
                self.wfile.write(b"data: " + json.dumps(event).encode("utf-8") + b"\n\n")
            self.wfile.flush()
            deadline = time.time() + 30
            while time.time() < deadline:
                self.wfile.write(b": keep-alive\n\n")
                self.wfile.flush()
                time.sleep(2)
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

    def do_GET(self):  # noqa: N802 - stdlib signature
        path = urlparse(self.path).path
        if path == "/api/state":
            return self.send_json(app_state())
        if path == "/api/access":
            return self.send_json({"mode": "ask"})
        if path == "/api/files":
            return self.send_json({"files": []})
        if path == "/api/documents/recent":
            return self.send_json({"documents": []})
        if path.startswith("/api/tasks/") and path.endswith("/events"):
            task_id = path[len("/api/tasks/"):-len("/events")]
            return self.stream_events(task_id)
        if path.startswith("/api/"):
            return self.send_json({})
        return super().do_GET()


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def launch_browser(playwright):
    candidates = [
        shutil.which("msedge"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("chrome"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    executable = next((Path(value) for value in candidates if value and Path(value).is_file()), None)
    try:
        return playwright.chromium.launch(headless=True), "Playwright Chromium"
    except Exception:
        if executable is None:
            raise RuntimeError("Playwright Chromium is unavailable and no local Edge/Chrome executable was found")
        return playwright.chromium.launch(headless=True, executable_path=str(executable)), str(executable)


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def tree_digest(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        digest.update(str(path.relative_to(root)).encode("utf-8"))
        digest.update(sha256(path).encode("ascii"))
    return digest.hexdigest()


def open_task(page, query: str, label: str) -> None:
    # The file-first build hides the sidebar, so tasks are reached through the
    # search modal (Ctrl+/).
    page.keyboard.press("Control+/")
    expect(page.locator(".search-modal")).to_be_visible()
    page.fill(".search-modal-input input", query)
    result = page.locator(".search-result", has_text=label)
    expect(result).to_have_count(1)
    result.click()
    expect(page.locator(".search-modal")).to_have_count(0)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--web-dir", default="web/dist")
    parser.add_argument("--output-dir", default="build/billing-ui")
    args = parser.parse_args()

    web_dir = Path(args.web_dir).resolve()
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    index = web_dir / "index.html"
    if not index.is_file():
        print(f"missing built web UI at {index}; run 'npm run build' in web/ first", file=sys.stderr)
        return 2

    port = free_port()
    handler = partial(MockHost, directory=str(web_dir))
    server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}/"

    report: dict = {
        "base": base,
        "webDir": str(web_dir),
        "indexSha256": sha256(index),
        "distTreeSha256": tree_digest(web_dir),
        "checks": [],
        "localeChecks": {},
    }
    failures: list[str] = []

    def record(name: str, expected: str, actual: str, locale: str = "en") -> None:
        ok = expected == actual
        report["checks"].append(
            {"name": name, "locale": locale, "expected": expected, "actual": actual, "ok": ok}
        )
        report["localeChecks"].setdefault(locale, []).append(name)
        if not ok:
            failures.append(f"{name}: expected {expected!r}, got {actual!r}")
        print(
            ("PASS " if ok else "FAIL ")
            + f"[{locale}] {name}: expected {expected!r} actual {actual!r}"
        )

    try:
        with sync_playwright() as playwright:
            browser, browser_name = launch_browser(playwright)
            report["browser"] = browser_name
            context = browser.new_context(viewport={"width": 1280, "height": 900})
            context.add_init_script("window.localStorage.setItem('lile-lang', 'en');")
            page = context.new_page()
            off_host: list[str] = []
            page.on(
                "request",
                lambda request: off_host.append(request.url)
                if not request.url.startswith(base)
                else None,
            )
            page.goto(base, wait_until="networkidle")

            open_task(page, "Billing", "Billing disclosure regression task")
            card = page.locator("details.billing-card")
            expect(card).to_be_visible()
            summary = card.locator("summary.billing-heading")
            summary_text = " ".join(summary.inner_text().split())
            record("collapsed summary amount", f"AI usage Reported cost {EXPECTED_AMOUNT}", summary_text)

            collapsed_text = " ".join(card.inner_text().split())
            record("collapsed shows no generation ids", f"AI usage Reported cost {EXPECTED_AMOUNT}", collapsed_text)
            expect(page.locator(".billing-list code")).to_have_count(3)
            expect(page.locator(".billing-list code:visible")).to_have_count(0)
            expect(page.get_by_text("gen-state-1", exact=True)).to_be_hidden()

            collapsed_path = output_dir / "billing-disclosure-collapsed.png"
            card.screenshot(path=str(collapsed_path))
            report["collapsedScreenshot"] = str(collapsed_path)

            summary.click()
            expect(card).to_have_attribute("open", "")
            meta = " ".join(card.locator(".billing-meta").inner_text().split())
            record("known/unknown/total counts", EXPECTED_META, meta)
            rows = card.locator(".billing-list li")
            expect(rows).to_have_count(3)
            record("call 1 row", "Call 1 $0.0042 gen-state-1", " ".join(rows.nth(0).inner_text().split()))
            record("call 2 row", "Call 2 $0.0008 gen-state-2", " ".join(rows.nth(1).inner_text().split()))
            record("unknown cost row", "Call 3 Cost unknown gen-state-3", " ".join(rows.nth(2).inner_text().split()))
            record(
                "per-call label",
                "Call 1",
                " ".join(rows.nth(0).locator("span").inner_text().split()),
            )
            expect(page.locator(".billing-list code", has_text="gen-duplicate")).to_have_count(0)
            record("duplicate state and sse record deduplicated", "3 calls", meta.split(" · ")[-1].strip())
            record("malformed billing json ignored", "3", str(rows.count()))

            expanded_path = output_dir / "billing-disclosure-expanded.png"
            page.screenshot(path=str(expanded_path))
            report["expandedScreenshot"] = str(expanded_path)

            open_task(page, "without billing", "Task without billing records")
            expect(page.locator("details.billing-card")).to_have_count(0)
            record("no card without records", "0", str(page.locator("details.billing-card").count()))

            record("no provider or off-host requests", "[]", json.dumps(sorted(set(off_host))))
            context.close()

            # The app reads its language from the lile-lang localStorage key
            # before the first render, so the Chinese flow sets that key on a
            # fresh context and re-runs the same billing disclosure.
            zh_context = browser.new_context(viewport={"width": 1280, "height": 900})
            zh_context.add_init_script("window.localStorage.setItem('lile-lang', 'zh');")
            zh_page = zh_context.new_page()
            zh_off_host: list[str] = []
            zh_page.on(
                "request",
                lambda request: zh_off_host.append(request.url)
                if not request.url.startswith(base)
                else None,
            )
            zh_page.goto(base, wait_until="networkidle")

            expect(zh_page.locator("html")).to_have_attribute("lang", "zh-CN")
            record(
                "locale applied",
                "zh-CN",
                zh_page.locator("html").get_attribute("lang") or "",
                "zh",
            )

            open_task(zh_page, "Billing", "Billing disclosure regression task")
            zh_card = zh_page.locator("details.billing-card")
            expect(zh_card).to_be_visible()
            zh_summary_text = " ".join(
                zh_card.locator("summary.billing-heading").inner_text().split()
            )
            record("collapsed summary amount", EXPECTED_SUMMARY_ZH, zh_summary_text, "zh")

            zh_collapsed_text = " ".join(zh_card.inner_text().split())
            record(
                "collapsed shows no generation ids",
                EXPECTED_SUMMARY_ZH,
                zh_collapsed_text,
                "zh",
            )
            expect(zh_page.locator(".billing-list code")).to_have_count(3)
            expect(zh_page.locator(".billing-list code:visible")).to_have_count(0)

            zh_card.locator("summary.billing-heading").click()
            expect(zh_card).to_have_attribute("open", "")
            zh_meta = " ".join(zh_card.locator(".billing-meta").inner_text().split())
            record("known/unknown/total counts", EXPECTED_META_ZH, zh_meta, "zh")
            zh_parts = [part.strip() for part in zh_meta.split("·")]
            record("known cost count", "2 已计费", zh_parts[0], "zh")
            record("unknown cost count", "1 待确认", zh_parts[1], "zh")
            record("total call count", "3 次调用", zh_parts[2], "zh")
            zh_rows = zh_card.locator(".billing-list li")
            expect(zh_rows).to_have_count(3)
            record(
                "call 1 row",
                "第 1 次调用 $0.0042 gen-state-1",
                " ".join(zh_rows.nth(0).inner_text().split()),
                "zh",
            )
            record(
                "call 2 row",
                "第 2 次调用 $0.0008 gen-state-2",
                " ".join(zh_rows.nth(1).inner_text().split()),
                "zh",
            )
            record(
                "unknown cost row",
                "第 3 次调用 费用未知 gen-state-3",
                " ".join(zh_rows.nth(2).inner_text().split()),
                "zh",
            )
            expect(zh_page.get_by_text("第 1 次调用", exact=True)).to_be_visible()
            record(
                "per-call label",
                "第 1 次调用",
                " ".join(zh_rows.nth(0).locator("span").inner_text().split()),
                "zh",
            )
            expect(zh_page.get_by_text("calls 1", exact=True)).to_have_count(0)
            record(
                "no english per-call label",
                "0",
                str(zh_page.get_by_text("calls 1", exact=True).count()),
                "zh",
            )
            expect(zh_page.locator(".billing-list code", has_text="gen-duplicate")).to_have_count(0)
            record(
                "duplicate state and sse record deduplicated",
                "3 次调用",
                zh_parts[2],
                "zh",
            )
            record("malformed billing json ignored", "3", str(zh_rows.count()), "zh")

            zh_expanded_path = output_dir / "billing-disclosure-zh-expanded.png"
            zh_card.screenshot(path=str(zh_expanded_path))
            report["zhExpandedScreenshot"] = str(zh_expanded_path)
            zh_page_path = output_dir / "billing-disclosure-zh-expanded-page.png"
            zh_page.screenshot(path=str(zh_page_path))
            report["zhExpandedPageScreenshot"] = str(zh_page_path)

            record(
                "no provider or off-host requests",
                "[]",
                json.dumps(sorted(set(zh_off_host))),
                "zh",
            )

            # A 150% scale Chinese run of the Claude task: an assistant answer,
            # 20 tool calls and an applied status.
            scale_context = browser.new_context(
                viewport={"width": 1280, "height": 900}, device_scale_factor=1.5
            )
            scale_context.add_init_script("window.localStorage.setItem('lile-lang', 'zh');")
            scale_page = scale_context.new_page()
            scale_off_host: list[str] = []
            scale_page.on(
                "request",
                lambda request: scale_off_host.append(request.url)
                if not request.url.startswith(base)
                else None,
            )
            scale_page.goto(base, wait_until="networkidle")
            expect(scale_page.locator("html")).to_have_attribute("lang", "zh-CN")

            open_task(scale_page, "Claude", "Claude tool activity regression task")
            claude_card = scale_page.locator(".agent-card")
            expect(claude_card).to_be_visible()
            expect(claude_card).to_have_class(re.compile(r"\bapplied\b"))
            record("claude engine label", "Claude Code", " ".join(claude_card.locator(".agent-status b").inner_text().split()), "zh-150")
            record("claude applied status", "已应用", " ".join(claude_card.locator(".agent-status span").inner_text().split()), "zh-150")

            claude_toggle = claude_card.locator(".tool-toggle")
            expect(claude_toggle).to_be_visible()
            record("tool toggle count", "20", " ".join(claude_toggle.inner_text().split())[-2:], "zh-150")
            expect(claude_card.locator(".tool-events")).to_have_count(0)

            claude_billing = scale_page.locator("details.billing-card")
            expect(claude_billing).to_be_visible()
            record(
                "claude billing collapsed amount",
                "AI 用量 已报告费用 $0.0175",
                " ".join(claude_billing.locator("summary.billing-heading").inner_text().split()),
                "zh-150",
            )

            claude_collapsed_path = output_dir / "claude-tool-activity-zh-150-collapsed.png"
            scale_page.screenshot(path=str(claude_collapsed_path), full_page=True)
            report["claudeCollapsedScreenshot"] = str(claude_collapsed_path)

            claude_toggle.click()
            expect(claude_card.locator(".tool-events")).to_have_count(1)
            expect(claude_card.locator(".tool-event")).to_have_count(20)
            record("expanded tool count", "20", str(claude_card.locator(".tool-event").count()), "zh-150")
            record(
                "first tool row",
                "Read notes.md",
                " ".join(claude_card.locator(".tool-event").nth(0).inner_text().split()),
                "zh-150",
            )
            record(
                "last tool row",
                "Summarize changes",
                " ".join(claude_card.locator(".tool-event").nth(19).inner_text().split()),
                "zh-150",
            )
            expect(scale_page.get_by_text("Claude 已完成本地修改并应用。")).to_be_visible()
            record("claude answer visible", "1", str(scale_page.get_by_text("Claude 已完成本地修改并应用。").count()), "zh-150")

            claude_expanded_path = output_dir / "claude-tool-activity-zh-150-expanded.png"
            scale_page.screenshot(path=str(claude_expanded_path), full_page=True)
            report["claudeExpandedScreenshot"] = str(claude_expanded_path)

            claude_billing.locator("summary.billing-heading").click()
            expect(claude_billing).to_have_attribute("open", "")
            claude_meta = " ".join(claude_billing.locator(".billing-meta").inner_text().split())
            record("claude billing expanded meta", "2 已计费 · 1 待确认 · 3 次调用", claude_meta, "zh-150")
            claude_billing_expanded_path = output_dir / "claude-billing-zh-150-expanded.png"
            claude_billing.screenshot(path=str(claude_billing_expanded_path))
            report["claudeBillingExpandedScreenshot"] = str(claude_billing_expanded_path)

            record(
                "claude run makes no off-host request",
                "[]",
                json.dumps(sorted(set(scale_off_host))),
                "zh-150",
            )
            scale_context.close()
            zh_context.close()
            browser.close()
    finally:
        server.shutdown()
        server.server_close()

    report["failures"] = failures
    report_path = output_dir / "report.json"
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    report["reportPath"] = str(report_path)
    print(f"report: {report_path}")
    if failures:
        for failure in failures:
            print(f"FAILURE: {failure}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
