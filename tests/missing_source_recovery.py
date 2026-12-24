"""Headless UI proof for editing the request after a missing workspace file.

The test serves synthetic state through mocked local API replies. It uses the
real React frontend, blocks external network traffic, and records all API calls.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import socket
import subprocess
import time
import urllib.request

from PIL import Image
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PROMPT = "请读取不存在.csv，并生成补货建议.md。"
SESSION_DRAFT = "我正在编辑的当前任务草稿，不能丢失。"
PROJECT_DRAFT = "请保留这条已有项目草稿，不要覆盖。"
OTHER_PROMPT = "另一项任务中的合成内容。"
ERROR = "找不到指定的工作区文件，请检查文件名后重试。"


def reserve_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_ready(url: str, process: subprocess.Popen[bytes]) -> None:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Vite exited with code {process.returncode}")
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                if response.status == 200:
                    return
        except Exception:
            time.sleep(0.1)
    raise RuntimeError("Vite did not become ready")


def state() -> dict[str, object]:
    common = {"workspace": "synthetic-workspace", "engine": "local", "intent": "work", "changes": []}
    return {
        "local": True,
        "ready": True,
        "docker": False,
        "models": {"claude": "synthetic", "codex": "synthetic"},
        "workspaces": [{"id": "synthetic-workspace", "name": "synthetic workspace"}],
        "skills": [],
        "tasks": [
            {**common, "id": "success", "prompt": "查看现有文件并总结。", "status": "done", "created": "2026-12-24T00:00:00Z"},
            {**common, "id": "other-error", "prompt": OTHER_PROMPT, "status": "error", "created": "2026-12-23T00:00:00Z", "error": "合成的其他错误。"},
            {**common, "id": "missing-source", "prompt": PROMPT, "status": "error", "created": "2026-12-22T00:00:00Z", "error": ERROR},
        ],
        "settings": {"ready": True, "provider": "synthetic-local", "model": "synthetic"},
    }


def run(output: Path) -> dict[str, object]:
    output.mkdir(parents=True, exist_ok=True)
    port = reserve_port()
    base = f"http://127.0.0.1:{port}"
    with (output / "vite.log").open("wb") as log:
        server = subprocess.Popen(
            ["node", "node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", str(port), "--strictPort"],
            cwd=ROOT / "web", stdout=log, stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    requests: list[dict[str, str]] = []
    result: dict[str, object] = {
        "result": "failed", "source": "origin/staging 29e61a49 + isolated recovery patch",
        "scope": "real frontend, headless Chromium, synthetic task text/state, provider disabled, external traffic blocked",
    }
    try:
        wait_ready(base, server)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
            context.add_init_script("if(!localStorage.getItem('lile-lang')) localStorage.setItem('lile-lang','zh'); localStorage.setItem('lile-theme','light');")
            page = context.new_page()

            def mock_api(route):
                request = route.request
                path = request.url.split("?", 1)[0].removeprefix(base)
                requests.append({"method": request.method, "path": path})
                if path == "/api/state" and request.method == "GET":
                    route.fulfill(json=state())
                elif path == "/api/access" and request.method == "GET":
                    route.fulfill(json={"mode": "ask"})
                elif path == "/api/files" and request.method == "GET":
                    route.fulfill(json={"files": ["保留引用.md"]})
                elif path == "/api/documents/recent" and request.method == "GET":
                    route.fulfill(json={"documents": []})
                elif path.startswith("/api/tasks/") and path.endswith("/events"):
                    route.fulfill(status=200, content_type="text/event-stream", body="")
                else:
                    route.fulfill(status=404, json={"error": "unavailable in offline recovery test"})

            page.route("**/api/**", mock_api)
            page.route("https://**/*", lambda route: route.abort())
            page.goto(base, wait_until="domcontentloaded")
            expect(page.get_by_role("heading", name="你想处理什么任务？")).to_be_visible(timeout=15000)

            composer = page.locator(".composer-card textarea")
            composer.fill(PROJECT_DRAFT)
            page.locator(".thread-row[title*='现有文件']").click()
            expect(page.locator("[data-testid='edit-original-request']")).to_have_count(0)
            page.locator(".thread-row[title*='另一项任务']").click()
            expect(page.locator("[data-testid='edit-original-request']")).to_have_count(0)
            page.locator(".thread-row[title*='不存在.csv']").click()
            expect(page.get_by_role("button", name="编辑原请求")).to_be_visible()
            composer = page.locator(".composer-card textarea")
            composer.fill(SESSION_DRAFT)
            page.screenshot(path=str(output / "01-missing-source-error.png"), full_page=True)
            before_click = len(requests)
            page.get_by_role("button", name="编辑原请求").click()
            composer = page.locator(".composer-card textarea")
            expect(composer).to_have_value(PROMPT)
            expect(composer).to_be_focused()
            expect(page.get_by_role("button", name=SESSION_DRAFT)).to_be_visible()
            expect(page.get_by_role("button", name=PROJECT_DRAFT)).to_be_visible()
            after_click = requests[before_click:]
            assert not any(item["method"] != "GET" for item in after_click), after_click
            assert not any(item["path"].startswith("/api/tasks/") and not item["path"].endswith("/events") for item in after_click), after_click
            assert composer.input_value() == PROMPT
            page.screenshot(path=str(output / "02-edit-original-request.png"), full_page=True)

            page.evaluate("localStorage.setItem('lile-lang','en')")
            page.reload(wait_until="domcontentloaded")
            expect(page.get_by_role("heading", name="What would you like to work on?")).to_be_visible(timeout=15000)
            page.locator(".thread-row[title*='不存在.csv']").click()
            expect(page.get_by_role("button", name="Edit original request")).to_be_visible()
            page.screenshot(path=str(output / "03-english-label.png"), full_page=True)
            browser.close()

        frames = [Image.open(output / name).convert("RGB") for name in ("01-missing-source-error.png", "02-edit-original-request.png")]
        frames[0].save(output / "recovery-flow.gif", save_all=True, append_images=frames[1:], duration=1100, loop=0)
        result.update({
            "result": "passed",
            "cases": ["successful task unchanged", "unrelated error has no action", "missing-source action visible", "original request restored and focused", "current task draft preserved", "project draft preserved", "no write or task submit before explicit send", "English action label"],
            "api_trace": requests,
            "write_attempts": [item for item in requests if item["method"] != "GET"],
            "evidence": ["01-missing-source-error.png", "02-edit-original-request.png", "03-english-label.png", "recovery-flow.gif"],
        })
        (output / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        return result
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=5)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(run(args.output_dir), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
