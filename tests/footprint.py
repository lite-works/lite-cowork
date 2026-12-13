"""Compare installed Lite Cowork builds on the same machine, offline and headless.

Run with --exe <installed lile.exe> --setup <installer> --output <report.json>.
Times cover a fresh host process and a true page reload, not Windows boot or
interactive WebView2 launch. The app runs in an isolated profile without keys.
"""
from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import math
from pathlib import Path
import statistics
import tempfile
import time

from playwright.sync_api import sync_playwright

from ecommerce_install import _call
import ordering


def tree_sizes(root):
    by_component = {}
    for path in root.rglob("*"):
        if path.is_file():
            key = path.relative_to(root).parts[0]
            by_component[key] = by_component.get(key, 0) + path.stat().st_size
    return {"total_bytes": sum(by_component.values()), "top_level_bytes": by_component}


def memory_bytes(pid):
    """Snapshot the host tree. Headless Edge is a separate process."""
    try:
        import psutil
    except ImportError:
        return None
    host = psutil.Process(pid)
    total = 0
    for process in [host, *host.children(recursive=True)]:
        try:
            total += process.memory_info().rss
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return total


def summarize(values):
    return {"samples_ms": values, "median_ms": statistics.median(values),
            "p95_ms": sorted(values)[math.ceil(0.95 * len(values)) - 1]}


def bootstrap(base, bearer):
    # Windows may reset a connection as the newly launched listener comes up.
    # Only retry this ephemeral token request, never a user task.
    for attempt in range(4):
        try:
            status, raw = _call(base, "POST", "/api/bootstrap", bearer, payload={})
            if status != 200:
                raise RuntimeError(f"Bootstrap returned HTTP {status}")
            return json.loads(raw)["token"]
        except (ConnectionError, http.client.RemoteDisconnected):
            if attempt == 3:
                raise
            time.sleep(0.05)


def measure(exe, output, runs):
    cold, warm, memory = [], [], []
    with tempfile.TemporaryDirectory(prefix="lite-start-") as tmp, sync_playwright() as pw:
        root = Path(tmp)
        browser = pw.chromium.launch(channel="msedge", headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 1000}, locale="en-US")
        composer = page.locator("textarea:visible:not([disabled])").first
        for index in range(runs):
            data, home = root / f"data-{index}", root / f"home-{index}"
            data.mkdir()
            home.mkdir()
            port = ordering.reserve_port()
            base = f"http://127.0.0.1:{port}"
            start = time.perf_counter()
            proc = ordering.start_host(exe, data, port, root / "host.log", home, installed_only=True)
            try:
                ordering.wait_ready(base, proc, data)
                bearer = ordering.read_local_bearer(data)
                token = bootstrap(base, bearer)
                page.goto(f"{base}/#local={token}", wait_until="domcontentloaded")
                composer.wait_for(timeout=15000)
                cold.append(round((time.perf_counter() - start) * 1000, 2))
                memory.append(memory_bytes(proc.pid))
                if not index:
                    page.screenshot(path=output.with_suffix(".png"))
                start = time.perf_counter()
                page.reload(wait_until="domcontentloaded")
                composer.wait_for(timeout=15000)
                warm.append(round((time.perf_counter() - start) * 1000, 2))
                _call(base, "POST", "/api/stop", bearer, payload={})
            finally:
                ordering.wait_stopped(proc)
        browser.close()
        return {"browser": "Headless Edge " + browser.version, "cold_host": summarize(cold),
                "warm_reload": summarize(warm), "host_tree_rss_bytes_excluding_browser": memory}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--setup", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--runs", type=int, default=20)
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    exe = args.exe.resolve(strict=True)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    report = {"setup_bytes": args.setup.stat().st_size,
              "setup_sha256": hashlib.sha256(args.setup.read_bytes()).hexdigest(),
              "installed": tree_sizes(exe.parent), **measure(exe, args.output, args.runs)}
    args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"n={args.runs}, cold host p95={report['cold_host']['p95_ms']} ms, "
          f"warm reload p95={report['warm_reload']['p95_ms']} ms")


if __name__ == "__main__":
    main()
