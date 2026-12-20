"""Verify repeat-task UI sends only the edited request and source task ID.

The applied task and its event stream are synthetic; task submission is mocked
at the local HTTP boundary, so no model or provider is contacted.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid

from playwright.sync_api import expect, sync_playwright

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready
from desktop import api_json


OLD_RESULT = "SYNTHETIC_PREVIOUS_RESULT_MUST_NOT_BE_SENT"
NEW_PROMPT = "Re-run the summary for this week's changed input and cite the new rows."


def launch_browser(pw):
    candidates = [
        shutil.which("msedge"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("chrome"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    executable = next((Path(p) for p in candidates if p and Path(p).is_file()), None)
    try:
        return pw.chromium.launch(headless=True)
    except Exception:
        if executable is None:
            raise RuntimeError("Playwright Chromium is unavailable and no local Edge/Chrome was found")
        return pw.chromium.launch(headless=True, executable_path=str(executable))


def run(exe: Path, output: Path) -> dict[str, object]:
    report: dict[str, object] = {"result": "failed", "task_and_events": "synthetic", "submission": "mocked local API; no model call"}
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lile-repeat-ui-") as temporary:
        root = Path(temporary)
        data, home = root / "data", root / "home"
        data.mkdir(); home.mkdir()
        original, changed = root / "original-workspace", root / "changed-workspace"
        original.mkdir(); changed.mkdir()
        (original / "input.csv").write_text("id,amount\nold,10\n", encoding="utf-8")
        (changed / "input.csv").write_text("id,amount\nnew-a,14\nnew-b,18\n", encoding="utf-8")
        port = reserve_port()
        base = f"http://127.0.0.1:{port}"
        process = start_host(exe, data, port, output / "host.log", home)
        try:
            wait_ready(base, process, data)
            bearer = local_bearer(data)
            original_workspace = api_json(base, "/api/workspaces", bearer, {"path": str(original)})["id"]
            changed_workspace = api_json(base, "/api/workspaces", bearer, {"path": str(changed)})["id"]
            token = api_json(base, "/api/bootstrap", bearer, {})["token"]
            task_id = str(uuid.uuid4())
            previous = {
                "id": task_id, "workspace": original_workspace,
                "prompt": "Summarize the previous input in a short report.",
                "engine": "claude", "skill": "report", "parent": "",
                "status": "applied", "created": "2026-12-13T12:00:00Z", "changes": [],
            }
            submitted: list[dict[str, object]] = []

            with sync_playwright() as pw:
                browser = launch_browser(pw)
                context = browser.new_context(viewport={"width": 1440, "height": 1000})
                context.add_init_script("localStorage.setItem('lile-lang','en'); localStorage.setItem('lile-theme','light');")
                page = context.new_page()

                def state_route(route):
                    state = api_json(base, "/api/state", bearer)
                    state["ready"] = True
                    state["workspaces"] = [
                        {"id": original_workspace, "name": "original-workspace"},
                        {"id": changed_workspace, "name": "changed-workspace"},
                    ]
                    state["skills"] = [{"name": "report", "description": "Create a report", "enabled": True}]
                    state["tasks"] = [previous]
                    route.fulfill(json=state)

                def event_route(route):
                    events = [
                        {"seq": 1, "type": "text", "text": OLD_RESULT},
                        {"seq": 2, "type": "status", "text": "applied"},
                    ]
                    body = "".join("data: " + json.dumps(item) + "\n\n" for item in events)
                    route.fulfill(status=200, headers={"Content-Type": "text/event-stream"}, body=body)

                def task_route(route):
                    payload = route.request.post_data_json
                    submitted.append(payload)
                    route.fulfill(json={
                        "id": str(uuid.uuid4()), "workspace": payload["workspace"],
                        "prompt": payload["prompt"], "engine": payload["engine"],
                        "skill": payload.get("skill"), "status": "queued",
                        "created": "2026-12-13T12:05:00Z", "changes": [],
                        "repeatOf": payload.get("repeatOf", ""),
                    })

                page.route("**/api/state*", state_route)
                page.route(f"**/api/tasks/{task_id}/events", event_route)
                page.route("**/api/tasks", task_route)
                page.goto(f"{base}/#local={token}", wait_until="networkidle", timeout=30_000)
                menu = page.get_by_test_id("menu")
                if menu.count() and menu.is_visible():
                    menu.click()
                page.locator(".thread-row").filter(has_text=previous["prompt"]).click()
                expect(page.get_by_text(OLD_RESULT, exact=False)).to_be_visible(timeout=10_000)
                page.get_by_test_id("repeat-ai-task").click()
                composer = page.locator(".task-home .composer-card")
                composer.wait_for(state="visible")
                prompt = composer.locator("textarea")
                expect(prompt).to_have_value(previous["prompt"])
                prompt.fill(NEW_PROMPT)
                composer.locator(".attach-button").click()
                composer.locator("select.workspace-select").select_option(changed_workspace)
                assert "report" in composer.inner_text(), "the source task's skill was not preserved in the repeat composer"
                page.screenshot(path=str(output / "repeat-edited-before-submit.png"), full_page=True)
                with page.expect_response(lambda response: response.url.endswith("/api/tasks") and response.request.method == "POST") as event:
                    composer.locator(".send-button").click()
                assert event.value.ok
                assert len(submitted) == 1, submitted
                payload = submitted[0]
                assert payload["repeatOf"] == task_id, payload
                assert payload["workspace"] == changed_workspace, payload
                assert payload["prompt"] == NEW_PROMPT, payload
                assert payload.get("parent") in (None, ""), payload
                assert payload.get("skill") == "report", payload
                assert OLD_RESULT not in json.dumps(payload), "previous result leaked into the new request"
                report["payload"] = {key: payload.get(key) for key in ("workspace", "prompt", "skill", "parent", "repeatOf")}
                report["result"] = "passed"
                context.close(); browser.close()
        finally:
            stop_host(process)
    result_path = output / "repeat-ui-result.json"
    result_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({"result": report["result"], "report": str(result_path)}, indent=2))
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    report = run(args.exe.resolve(strict=True), args.output_dir.resolve())
    return 0 if report["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
