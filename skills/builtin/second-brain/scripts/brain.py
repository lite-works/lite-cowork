#!/usr/bin/env python3
"""Small workspace-scoped CLI using the Second Brain project's OKF serializer."""

from __future__ import annotations

import argparse
import json
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

import okf


COLLECTIONS = ("Agent", "Skills", "Knowledge")


def vault_path(create: bool = False) -> Path:
    """Resolve only the dedicated relative vault and reject symlink escapes."""
    root = Path.cwd().resolve()
    vault = root / "Second Brain"
    if vault.is_symlink():
        raise ValueError("Second Brain must be a real workspace directory")
    if create:
        vault.mkdir(exist_ok=True)
    if vault.exists() and not vault.resolve().is_relative_to(root):
        raise ValueError("Second Brain resolves outside the current workspace")
    return vault


def load_concepts(vault: Path) -> list[dict]:
    concepts = []
    if not vault.exists():
        return concepts
    base = vault.resolve()
    for path in sorted(vault.rglob("*.md")):
        if path.is_symlink() or not path.resolve().is_relative_to(base):
            raise ValueError(f"Refusing symlink in vault: {path.relative_to(vault)}")
        rel = path.relative_to(vault).as_posix()
        concept_id = rel[:-3]
        concept = okf.from_markdown(path.read_text(encoding="utf-8"), rel)
        concept["id"] = concept_id
        concept["path"] = rel
        concepts.append(concept)
    return concepts


def find_concept(concepts: list[dict], ident: str) -> dict:
    matches = [c for c in concepts if c["id"] == ident or c.get("title", "").casefold() == ident.casefold()]
    if len(matches) != 1:
        if not matches:
            raise ValueError(f"No Concept matches {ident!r}")
        raise ValueError("Title is ambiguous; use the workspace-relative Concept ID")
    return matches[0]


def payload(concept: dict) -> dict:
    return {
        "id": concept["id"],
        "title": concept.get("title"),
        "type": concept.get("type"),
        "collection": concept.get("collection"),
        "tags": concept.get("tags") or [],
        "content": concept.get("body") or "",
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="brain", description="Workspace-local OKF Markdown memory")
    commands = parser.add_subparsers(dest="command", required=True)
    add = commands.add_parser("add", help="add a Concept without overwriting existing notes")
    add.add_argument("--collection", choices=COLLECTIONS, default="Agent")
    add.add_argument("--title", required=True)
    add.add_argument("--content", required=True)
    add.add_argument("--tags", default="")
    add.add_argument("--source", action="append", default=[])
    add.add_argument("--json", action="store_true")

    search = commands.add_parser("search", help="search title, content, tags, and collection")
    search.add_argument("query")
    search.add_argument("--collection", choices=COLLECTIONS)
    search.add_argument("--json", action="store_true")

    listing = commands.add_parser("list", help="list Concepts in the vault")
    listing.add_argument("--collection", choices=COLLECTIONS)
    listing.add_argument("--json", action="store_true")

    show = commands.add_parser("show", help="read a Concept by ID or unique title")
    show.add_argument("ident")
    show.add_argument("--json", action="store_true")

    update = commands.add_parser("update", help="replace a Concept's content or tags")
    update.add_argument("ident")
    update.add_argument("--content", required=True)
    update.add_argument("--tags")
    update.add_argument("--json", action="store_true")
    return parser


def emit(value, as_json: bool) -> None:
    if as_json:
        print(json.dumps(value, ensure_ascii=False, indent=2))
    elif isinstance(value, list):
        for item in value:
            print(f"{item['id']}\t{item['title']}\t[{item['collection'] or ''}]")
    else:
        print(f"{value['id']}\t{value['title']}\t[{value['collection'] or ''}]")


def main() -> int:
    args = build_parser().parse_args()
    try:
        vault = vault_path(create=args.command in {"add", "update"})
        concepts = load_concepts(vault)
        if args.command == "add":
            title = args.title.strip()
            content = args.content.strip()
            if not title or len(title) > 160 or not content:
                raise ValueError("Title must be 1–160 characters and content must not be empty")
            if any(c.get("collection") == args.collection and c.get("title", "").casefold() == title.casefold() for c in concepts):
                raise ValueError("A Concept with this title already exists in that collection")
            concept = {
                "sb_id": uuid.uuid4().hex,
                "type": "Note",
                "title": title,
                "collection": args.collection,
                "tags": sorted({tag.strip() for tag in args.tags.split(",") if tag.strip()}),
                "sources": args.source,
                "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "body": content,
            }
            rel = okf.concept_path(concept)
            destination = vault / rel
            if destination.exists() or destination.is_symlink():
                raise ValueError("The generated Concept path already exists; inspect it before choosing another title")
            if destination.parent.exists() and not destination.parent.resolve().is_relative_to(vault.resolve()):
                raise ValueError("Concept collection resolves outside the vault")
            destination.parent.mkdir(parents=True, exist_ok=True)
            if not destination.resolve().is_relative_to(vault.resolve()):
                raise ValueError("Concept path resolves outside the vault")
            with destination.open("x", encoding="utf-8", newline="\n") as handle:
                handle.write(okf.to_markdown(concept))
            result = {"id": rel[:-3], "title": title, "collection": args.collection, "tags": concept["tags"], "content": content}
            emit(result, args.json)
            return 0

        if args.command == "list":
            result = [payload(c) for c in concepts if not args.collection or c.get("collection") == args.collection]
        elif args.command == "search":
            query = args.query.casefold().strip()
            if not query:
                raise ValueError("Search query must not be empty")
            result = [payload(c) for c in concepts if (not args.collection or c.get("collection") == args.collection)
                      and query in " ".join([c.get("title") or "", c.get("body") or "", " ".join(c.get("tags") or []), c.get("collection") or ""]).casefold()]
        elif args.command == "show":
            result = payload(find_concept(concepts, args.ident))
        elif args.command == "update":
            concept = find_concept(concepts, args.ident)
            source = vault / concept["path"]
            if source.is_symlink() or not source.resolve().is_relative_to(vault.resolve()):
                raise ValueError("Refusing to write outside the vault")
            concept["body"] = args.content.strip()
            if not concept["body"]:
                raise ValueError("Content must not be empty")
            if args.tags is not None:
                concept["tags"] = sorted({tag.strip() for tag in args.tags.split(",") if tag.strip()})
            concept["timestamp"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
            with source.open("w", encoding="utf-8", newline="\n") as handle:
                handle.write(okf.to_markdown(concept))
            result = payload(concept)
        else:
            raise ValueError("Unsupported command")
        emit(result, args.json)
        return 0
    except (OSError, ValueError) as exc:
        print(f"brain: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
