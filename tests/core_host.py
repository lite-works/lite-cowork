"""Small disposable host helpers shared by the core-only UI checks."""
from __future__ import annotations

import os
from pathlib import Path
import socket
import subprocess
import time
import urllib.error
import urllib.request


def reserve_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def start_host(exe: Path, data_dir: Path, port: int, log_path: Path,
               isolated_home: Path | None = None, *, installed_only: bool = False) -> subprocess.Popen[bytes]:
    env = os.environ.copy()
    env["LILE_DATA_DIR"] = str(data_dir)
    env["LILE_PORT"] = str(port)
    env.pop("OPENROUTER_API_KEY", None)
    for name in ("BADLANDS_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"):
        env.pop(name, None)
    if installed_only:
        env["PATH"] = os.path.join(env["SYSTEMROOT"], "System32")
        env.pop("NODE_PATH", None)
        env.pop("NODE_OPTIONS", None)
    if isolated_home is not None:
        isolated_home.mkdir(parents=True, exist_ok=True)
        env["USERPROFILE"] = str(isolated_home)
        env["HOME"] = str(isolated_home)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("ab") as log:
        return subprocess.Popen(
            [str(exe), "serve", "--port", str(port)],
            cwd=exe.parent if installed_only else None,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )


def wait_ready(base_url: str, process: subprocess.Popen[bytes], data_dir: Path,
               timeout: float = 20) -> None:
    deadline = time.monotonic() + timeout
    last_error = "host has not responded"
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Lile host exited with code {process.returncode}")
        if (data_dir / "local.token").is_file():
            try:
                with urllib.request.urlopen(base_url, timeout=1) as response:
                    if response.status < 500:
                        return
            except Exception as error:
                last_error = str(error)
        time.sleep(0.1)
    raise RuntimeError(f"Lile host did not become ready: {last_error}")


def local_bearer(data_dir: Path) -> str:
    value = (data_dir / "local.token").read_text(encoding="utf-8").strip()
    if not value:
        raise RuntimeError("temporary local bearer was empty")
    return value


def stop_host(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)
