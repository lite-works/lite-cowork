"""Shared source identity and artifact path helpers for production proof."""
from __future__ import annotations

import re
import subprocess
from pathlib import Path

SHA_RE = re.compile(r"^[0-9a-f]{40}$")


def resolve_staging_sha(repo_root: Path, requested: str | None) -> str:
    """Resolve origin/staging or verify an explicit SHA; never infer from local HEAD."""
    candidate = requested
    if not candidate:
        candidate = "origin/staging"
    git_dir = repo_root / ".git"
    if git_dir.exists():
        proc = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--verify", f"{candidate}^{{commit}}"],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0:
            resolved = proc.stdout.strip().lower()
            if SHA_RE.fullmatch(resolved):
                return resolved
        if requested:
            raise ValueError(f"Git cannot resolve the requested staging source: {candidate}")
        raise ValueError("Cannot resolve origin/staging; pass a full --staging-sha")
    if requested and SHA_RE.fullmatch(requested.lower()):
        return requested.lower()
    raise ValueError("outside a Git checkout, pass a full --staging-sha")


def evidence_root(repo_root: Path) -> Path:
    return repo_root / "evidence" / "production-proof"
