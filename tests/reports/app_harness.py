"""Boot the real local application for the report QA suite.

The harness never mocks the API and never opens a native folder dialog:
a workspace is registered by sending its absolute path, so the picker in
the server is never reached. The server runs hidden with its output in a
log file, and its data directory is an isolated temporary directory, so
the real user data is never touched.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from typing import Any
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
BINARY = ROOT / "build" / "lile-test.exe"


class ApiError(RuntimeError):
    """A non 2xx answer from the local application."""

    def __init__(self, status: int, body: bytes, path: str) -> None:
        super().__init__(f"{path} returned HTTP {status}: {body[:200].decode('utf-8', 'replace')}")
        self.status = status
        self.body = body
        self.path = path

    @property
    def message(self) -> str:
        try:
            payload = json.loads(self.body.decode("utf-8"))
        except Exception:
            return self.body[:200].decode("utf-8", "replace")
        return str(payload.get("error", payload))


@dataclass
class Response:
    status: int
    body: bytes

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))


def reserve_port() -> int:
    """A free loopback port."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def build_binary(rebuild: bool = False) -> Path:
    """Build the local host once into build/ (git ignored)."""
    if BINARY.exists() and not rebuild:
        return BINARY
    BINARY.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["go", "build", "-trimpath", "-o", str(BINARY), "./cmd/lile"],
        cwd=ROOT,
        check=True,
    )
    return BINARY


class LocalApp:
    """A running local host with an isolated data directory."""

    def __init__(self, workdir: Path | None = None, rebuild: bool = False) -> None:
        self._workdir = Path(workdir) if workdir else Path(tempfile.mkdtemp(prefix="lite-reports-qa-"))
        self._workdir.mkdir(parents=True, exist_ok=True)
        self._owns_workdir = workdir is None
        self._process: subprocess.Popen[bytes] | None = None
        self._log_path = self._workdir / "lile-server.log"
        self.port = reserve_port()
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.data_dir = self._workdir / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._token = ""
        self.binary = build_binary(rebuild=rebuild)

    # ------------------------------------------------------------ lifecycle
    def start(self, timeout: float = 30.0) -> "LocalApp":
        env = dict(os.environ)
        env["LILE_DATA_DIR"] = str(self.data_dir)
        env["LILE_PORT"] = str(self.port)
        creation = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self._log = self._log_path.open("wb")
        self._process = subprocess.Popen(
            [str(self.binary), "serve", "--port", str(self.port)],
            cwd=ROOT,
            env=env,
            stdout=self._log,
            stderr=subprocess.STDOUT,
            creationflags=creation,
        )
        deadline = time.monotonic() + timeout
        token_path = self.data_dir / "local.token"
        while time.monotonic() < deadline:
            if self._process.poll() is not None:
                raise RuntimeError(f"the local host exited; see {self._log_path}")
            if token_path.exists():
                self._token = token_path.read_text(encoding="utf-8").strip()
                try:
                    self.request("state")
                    return self
                except Exception:
                    pass
            time.sleep(0.1)
        raise RuntimeError(f"the local host did not start; see {self._log_path}")

    def stop(self) -> None:
        if self._process is not None:
            self._process.terminate()
            try:
                self._process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self._process.kill()
                self._process.wait(timeout=10)
            self._process = None
        with contextlib_suppress():
            self._log.close()
        if self._owns_workdir:
            shutil.rmtree(self._workdir, ignore_errors=True)

    def __enter__(self) -> "LocalApp":
        return self.start()

    def __exit__(self, *_exc: object) -> None:
        self.stop()

    # ------------------------------------------------------------------ api
    def request(self, path: str, payload: Any = None, method: str | None = None) -> Response:
        """Call the local API with the app's own auth and request shape."""
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        target = path if path.startswith("/") else "/api/" + path
        request = urllib.request.Request(
            self.base_url + target,
            data=data,
            headers={"Authorization": f"Bearer {self._token}", "Content-Type": "application/json"},
            method=method or ("POST" if data is not None else "GET"),
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return Response(response.status, response.read())
        except urllib.error.HTTPError as error:
            return Response(error.code, error.read())

    def call(self, path: str, payload: Any = None, method: str | None = None) -> Any:
        """Call the local API and raise ApiError on a non 2xx answer."""
        response = self.request(path, payload, method)
        if not response.ok:
            raise ApiError(response.status, response.body, path)
        return response.json()

    def browser_token(self) -> str:
        """A short lived token the browser can use, like the desktop flow."""
        payload = self.call("bootstrap", {})
        token = str(payload.get("token", ""))
        if not token:
            raise RuntimeError("the local host did not return a browser token")
        return token

    def register_workspace(self, path: Path) -> dict[str, Any]:
        """Register a workspace by explicit path, so no dialog is shown."""
        return self.call("workspaces", {"path": str(Path(path).resolve())})

    def state(self) -> dict[str, Any]:
        return self.call("state")

    def log_text(self) -> str:
        return self._log_path.read_text(encoding="utf-8", errors="replace") if self._log_path.exists() else ""


class contextlib_suppress:
    """Tiny suppressor so the harness has no extra import surface."""

    def __enter__(self) -> None:
        return None

    def __exit__(self, *_exc: object) -> bool:
        return True


def main() -> int:
    """Boot the host, register a temporary workspace and print the result."""
    with LocalApp() as app:
        workspace = Path(tempfile.mkdtemp(prefix="lite-reports-workspace-"))
        (workspace / "ledger.csv").write_text("id,amount\n001,1.05\n", encoding="utf-8")
        registered = app.register_workspace(workspace)
        state = app.state()
        print(
            json.dumps(
                {
                    "base_url": app.base_url,
                    "workspace": registered,
                    "workspaces": state.get("workspaces", []),
                    "log": str(app._log_path),
                },
                indent=2,
            )
        )
        shutil.rmtree(workspace, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
