#!/usr/bin/env python3
"""Isolated, resumable driver for the Q061-Q080 office exam."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import sqlite3
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
CASE_IDS = [f"Q{i:03d}" for i in range(61, 81)]


def safe_turn(value):
    """Keep exam turns inside a disposable local workspace."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("empty exam turn")
    forbidden = re.compile(r"\b(send|email|外发|发送|删除|delete|付款|下单|upload|上传|network|联网)\b", re.I)
    if forbidden.search(value):
        raise ValueError("turn requests an external or destructive action")
    return value


def load_cases(path):
    cases = json.loads(path.read_text(encoding="utf-8"))
    by_id = {x.get("id"): x for x in cases if isinstance(x, dict)}
    if list(sorted(x for x in by_id if x in CASE_IDS)) != CASE_IDS:
        raise ValueError("case bank does not contain exactly Q061-Q080")
    selected = [by_id[x] for x in CASE_IDS]
    for c in selected:
        if c.get("category") not in ("office", "dialog"):
            raise ValueError("unexpected exam category")
        safe_turn(c.get("permissions"))
        safe_turn(c.get("prompt"))
        for t in c.get("turns", []): safe_turn(t)
    return selected


def deletion_changes(changes):
    """A deleted side has no new hash; a rename is an add plus a delete."""
    return [change for change in changes
            if change.get("kind") == "deleted" or not change.get("newHash")]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", required=True, type=Path)
    ap.add_argument("--output-dir", required=True, type=Path)
    ap.add_argument("--cases", type=Path, default=ROOT / "tests/quality_cases.json")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--mock-cli", action="store_true", help="exercise isolation and resume flow without a model")
    ap.add_argument("--use-current-provider", action="store_true",
                    help="copy only current provider settings into isolated per-case profiles")
    ap.add_argument("--only", action="append", default=[], help="run only selected Q061-Q080 IDs")
    a = ap.parse_args()
    exe = a.exe.resolve(strict=not (a.dry_run or a.mock_cli))
    output = a.output_dir.resolve()
    if output.exists() and any(output.iterdir()) and not a.resume:
        ap.error("output directory is not empty; use --resume for the same exclusive batch")
    output.mkdir(parents=True, exist_ok=True)
    lock = output / ".quality-office.lock"
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.close(fd)
    except FileExistsError:
        ap.error("batch is already locked")
    try:
        cases = load_cases(a.cases.resolve(strict=True))
        if a.only:
            if any(cid not in CASE_IDS for cid in a.only):
                ap.error("--only must use Q061-Q080 IDs")
            cases = [c for c in cases if c["id"] in set(a.only)]
        manifest = {"exam": "Q061-Q080", "exe_sha256": hashlib.sha256(exe.read_bytes()).hexdigest() if exe.is_file() else None,
                    "cases": [{"id": c["id"], "hidden": bool(c.get("hidden")),
                               "turn_count": len(c.get("turns", [])) + 1} for c in cases]}
        (output / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        if a.dry_run:
            print(json.dumps({"dry_run": True, "case_count": len(cases), "engine": "configured default",
                              "build_sha256": manifest["exe_sha256"], "network_calls": 0,
                              "requests_or_credentials_written": False}))
            return 0
        if a.mock_cli:
            settings = None
        else:
            if not a.use_current_provider: raise RuntimeError("pass --use-current-provider to authorize settings-only copy")
            profile = (Path(os.environ["LOCALAPPDATA"]) / "lile/data").resolve(strict=True)
            settings = profile / "provider.json"
            config = json.loads(settings.read_text(encoding="utf-8"))
            if not isinstance(config.get("key"), str) or not config["key"].strip():
                raise RuntimeError("current provider settings are not configured")
        results_path = output / "results.json"
        results = json.loads(results_path.read_text(encoding="utf-8")) if a.resume and results_path.exists() else {}
        for case in cases:
            if case["id"] in results: continue
            case_dir = output / "workspaces" / case["id"]
            case_dir.mkdir(parents=True, exist_ok=True)
            case_turns = case.get("turns", [""])
            first = case["permissions"] + "\n"
            if len(case_turns) > 1:
                first += case_turns[0]
            else:
                first += case.get("prompt", "") + "\n" + case_turns[0]
            turns = [first, *case_turns[1:]]
            prior = results.get(case["id"], {})
            task_id = prior.get("task_id"); records = list(prior.get("turns", [])); started = time.monotonic()
            results[case["id"]] = {"state": "running", "task_id": task_id, "turns": records}
            results_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
            profile_dir = output / ".profiles" / case["id"]
            profile_dir.mkdir(parents=True, exist_ok=True)
            case_settings = profile_dir / "provider.json"
            if settings: shutil.copyfile(settings, case_settings)
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            env = {**os.environ, "LILE_DATA_DIR": str(profile_dir), "LILE_PORT": str(port),
                   "LILE_TASK_RUNTIME": "docker"}
            env["NO_PROXY"] = "127.0.0.1,localhost"
            env["no_proxy"] = env["NO_PROXY"]
            env.pop("OPENROUTER_API_KEY", None)
            pending_deletion = False
            try:
              for turn in turns[len(records):]:
                cmd = [str(exe), "run", "--workspace", str(case_dir), "--prompt", turn, "--json", "--port", str(port)]
                if task_id: cmd += ["--parent", task_id]
                if a.mock_cli:
                    task_id = f"mock-{case['id']}"
                    answer_path = case_dir / f"mock-answer-{len(records)+1}.txt"
                    answer_path.write_text(f"Mock substantive answer for {case['id']} turn {len(records)+1}.", encoding="utf-8")
                    result = {"id": task_id, "status": "done", "changes": [{"path": answer_path.name,
                              "newHash": hashlib.sha256(answer_path.read_bytes()).hexdigest()}]}
                else:
                    p = subprocess.run(cmd, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1020,
                                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    if p.returncode: raise RuntimeError(f"{case['id']} failed; see local stderr artifact")
                    if p.stdout:
                        result = json.loads(p.stdout)
                    else:
                        db = sqlite3.connect(profile_dir / "lile.sqlite")
                        try:
                            row = db.execute("SELECT info FROM tasks ORDER BY rowid DESC LIMIT 1").fetchone()
                            if not row: raise RuntimeError(f"{case['id']} completed without a task record")
                            result = json.loads(row[0])
                        finally:
                            db.close()
                    task_id = result.get("id", task_id)
                artifacts = []
                previews = []
                changes = result.get("changes", [])
                for artifact in changes:
                    rel = Path(str(artifact.get("path", "")))
                    target = (case_dir / rel).resolve()
                    if (rel.is_absolute() or not rel.parts or ".." in rel.parts or
                            case_dir.resolve() not in target.parents or ".profile" in rel.parts):
                        raise RuntimeError(f"{case['id']} proposed an out-of-scope path")
                    if target.exists() and not target.is_file():
                        raise RuntimeError(f"{case['id']} proposed a non-regular target")
                deletes = deletion_changes(changes)
                if deletes:
                    answer = ""
                    if not a.mock_cli:
                        db = sqlite3.connect(profile_dir / "lile.sqlite")
                        try:
                            texts = [bytes(row[0]).decode("utf-8", "replace") for row in db.execute(
                                "SELECT CAST(text AS BLOB) FROM events WHERE task=? AND type='text' ORDER BY seq", (task_id,))]
                        finally:
                            db.close()
                        answer = "\n\n".join(texts)
                        answer = re.sub(r"(?i)(api[_ -]?key|token|password)\s*[:=]\s*\S+", r"\1=[REDACTED]", answer)
                    records.append({"task_id": task_id, "status": "review_pending_deletion",
                                    "answer": answer,
                                    "pending_deletions": [{"path": item.get("path"), "oldHash": item.get("oldHash")}
                                                          for item in deletes],
                                    "unapplied_changes": changes})
                    results[case["id"]] = {"state": "complete", "runs": 1,
                                             "outcome": "pending_deletion_review",
                                             "remaining_turns_not_started": len(turns) - len(records),
                                             "turns": records}
                    results_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
                    pending_deletion = True
                    break
                for artifact in changes:
                    rel = Path(str(artifact.get("path", "")))
                    target = (case_dir / rel).resolve()
                    if a.mock_cli:
                        if not target.is_file(): raise RuntimeError("mock artifact missing")
                        preview_bytes = target.read_bytes()
                    else:
                        preview = subprocess.run([str(exe), "preview", "--id", task_id, "--path", rel.as_posix(), "--port", str(port)],
                                                  env=env, capture_output=True, timeout=120,
                                                  creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                        if preview.returncode: raise RuntimeError(f"{case['id']} preview failed")
                        preview_bytes = preview.stdout
                    digest = hashlib.sha256(preview_bytes).hexdigest()
                    expected_hash = str(artifact.get("newHash", "")).lower()
                    if expected_hash and digest.lower() != expected_hash:
                        raise RuntimeError(f"{case['id']} preview hash mismatch")
                    previews.append((rel, target, preview_bytes, digest))
                answer = ""
                if not a.mock_cli:
                    applied = subprocess.run([str(exe), "apply", "--id", task_id, "--port", str(port)], env=env,
                                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
                                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    if applied.returncode: raise RuntimeError(f"{case['id']} apply failed")
                    db = sqlite3.connect(profile_dir / "lile.sqlite")
                    try:
                        row = db.execute("SELECT info FROM tasks WHERE id=?", (task_id,)).fetchone()
                        if not row or json.loads(row[0]).get("status") != "applied":
                            raise RuntimeError(f"{case['id']} apply not confirmed")
                        texts = [bytes(row[0]).decode("utf-8", "replace") for row in db.execute(
                            "SELECT CAST(text AS BLOB) FROM events WHERE task=? AND type='text' ORDER BY seq", (task_id,))]
                    finally:
                        db.close()
                    if texts:
                        answer = "\n\n".join(texts)
                        answer = re.sub(r"(?i)(api[_ -]?key|token|password)\s*[:=]\s*\S+", r"\1=[REDACTED]", answer)
                for rel, target, preview_bytes, digest in previews:
                    if not target.is_file(): raise RuntimeError(f"{case['id']} applied artifact missing")
                    actual = target.read_bytes()
                    if hashlib.sha256(actual).hexdigest() != digest:
                        raise RuntimeError(f"{case['id']} applied artifact hash mismatch")
                    item = {"path": str(rel), "sha256": digest, "bytes": len(actual)}
                    if len(actual) <= 200_000:
                        body = actual.decode("utf-8", errors="replace")
                        body = re.sub(r"(?i)(api[_ -]?key|token|password)\s*[:=]\s*\S+", r"\1=[REDACTED]", body)
                        item["text"] = body
                    artifacts.append(item)
                records.append({"task_id": task_id, "status": "applied" if not a.mock_cli else result.get("status"),
                                "artifacts": artifacts, "answer": answer})
                results[case["id"]] = {"state": "running", "task_id": task_id, "turns": records}
                results_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
              if pending_deletion:
                continue
              results[case["id"]] = {"state": "complete", "runs": 1,
                                     "elapsed_seconds": round(time.monotonic()-started, 2), "turns": records}
              results_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
            finally:
              case_settings.unlink(missing_ok=True)
        return 0
    finally:
        lock.unlink(missing_ok=True)


if __name__ == "__main__": raise SystemExit(main())
