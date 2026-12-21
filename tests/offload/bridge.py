"""Fail-closed authorization bridge for approved Offload Desktop tasks.

The bridge never launches an agent. It validates receipts and relays the exact
caller-approved payload to a host transport supplied by the caller.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import sys
import uuid
from pathlib import Path


class Rejected(ValueError):
    pass


def read_bytes(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except OSError as exc:
        raise Rejected(f"cannot read {path}: {exc}") from exc


def parse_json(data: bytes, path: Path):
    try:
        return json.loads(data.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise Rejected(f"cannot read JSON {path}: {exc}") from exc


def read_json(path: Path):
    return parse_json(read_bytes(path), path)


def read_json_attested(path: Path):
    data = read_bytes(path)
    return parse_json(data, path), digest(data)


def require(ok: bool, message: str):
    if not ok:
        raise Rejected(message)


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def offload_artifact_digest(name: str, data: bytes) -> str:
    """Match Offload's single-file fingerprint framing: path\0file\0bytes\0."""
    return digest(name.encode("utf-8") + b"\0file\0" + data + b"\0")


def write_new(path: Path, doc):
    try:
        with path.open("x", encoding="utf-8") as f:
            json.dump(doc, f, sort_keys=True, indent=2)
            f.write("\n")
    except FileExistsError as exc:
        raise Rejected(f"refusing to overwrite existing state file {path}") from exc


def canonical_path(path: Path, job_root: Path, name: str, label: str) -> Path:
    expected = job_root / name
    require(path.resolve() == expected.resolve(), f"{label} must be the canonical assignment path {expected}")
    return expected


def valid_assignment(value) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value)) and value not in {".", ".."}


def authorize(receipt_path: Path, order_path: Path, expected_order_path: Path, out: Path):
    receipt, receipt_sha = read_json_attested(receipt_path)
    order_bytes = read_bytes(order_path)
    expected_bytes = read_bytes(expected_order_path)
    require(order_bytes == expected_bytes, "order bytes differ from caller-approved order")
    order = read_json(order_path)
    require(isinstance(receipt, dict) and isinstance(order, dict), "receipt and order must be objects")
    assignment = receipt.get("assignment_id")
    require(valid_assignment(assignment), "missing or invalid receipt assignment_id")
    require(order.get("assignment_id") == assignment, "assignment id mismatch")
    require(receipt.get("state") == "verified", "live Offload receipt is not verified")
    require(isinstance(receipt.get("recovery"), dict) and receipt["recovery"].get("state") == "verified", "Offload recovery is not verified")
    require(receipt.get("paths") == [order_path.name], "receipt scope must name only the actual order file")
    fv = receipt.get("fixed_verification")
    require(isinstance(fv, dict) and fv.get("status") == "passed" and type(fv.get("check_exit_code")) is int and fv["check_exit_code"] == 0, "fixed verification did not pass")
    od = digest(order_bytes)
    fingerprint = offload_artifact_digest(order_path.name, order_bytes)
    require(receipt.get("artifact_sha256") == fingerprint and fv.get("artifact_sha256") == fingerprint, "receipt Offload artifact fingerprint does not match actual order bytes")
    for key, value in (("model", "gpt-6-luna"), ("reasoning_effort", "high"), ("fork_turns", "none"), ("fast", False), ("fallback", False)):
        require(type(order.get(key)) is type(value) and order.get(key) == value, f"order {key} must be {value!r}")
    expected_tier = order.get("service_tier", "default")
    require(isinstance(expected_tier, str) and expected_tier.lower() in {"standard", "default"}, "order service_tier must be standard or default")
    job_root = order_path.resolve().parent
    out = canonical_path(out, job_root, f"{assignment}.authorized.json", "authorization output")
    doc = {"assignment_id": assignment, "job_root": str(job_root), "receipt_sha256": receipt_sha,
           "order_name": order_path.name, "order_sha256": od, "offload_artifact_sha256": fingerprint, "order_bytes_b64": base64.b64encode(order_bytes).decode("ascii"), "order": order,
           "approved_payload": order.get("message"), "service_tier_expected": expected_tier.lower(), "schema": 1}
    require(isinstance(doc["approved_payload"], str) and doc["approved_payload"], "order has no approved payload")
    auth_sha = digest(json.dumps(doc, sort_keys=True, indent=2).encode("utf-8") + b"\n")
    # This assignment-scoped admission survives a failed/moved output write and
    # prevents a second authorization at any caller-selected path.
    write_new(job_root / f"{assignment}.admitted", {"assignment_id": assignment, "receipt_sha256": receipt_sha,
                                                       "order_sha256": od, "authorization_path": str(out),
                                                       "authorization_sha256": auth_sha})
    write_new(out, doc)
    return doc


def bind(auth_path: Path, agent_id: str, out: Path):
    auth, auth_sha = read_json_attested(auth_path)
    require(isinstance(auth, dict), "authorization must be an object")
    uid = str(uuid.UUID(agent_id))
    require(auth.get("schema") == 1, "unsupported authorization schema")
    assignment = auth.get("assignment_id")
    require(isinstance(assignment, str) and assignment, "authorization has no assignment id")
    job_root = Path(auth.get("job_root", "")).resolve()
    require(auth_path.resolve() == (job_root / f"{assignment}.authorized.json").resolve(), "authorization is outside its canonical assignment path")
    canonical_path(out, job_root, f"{assignment}.bound.json", "binding output")
    admitted_path = job_root / f"{assignment}.admitted"
    admitted = read_json(admitted_path)
    require(isinstance(admitted, dict) and admitted.get("assignment_id") == assignment and admitted.get("order_sha256") == auth.get("order_sha256") and admitted.get("authorization_path") == str(auth_path.resolve()) and admitted.get("authorization_sha256") == auth_sha, "authorization lacks matching one-time admission")
    order = auth.get("order")
    require(isinstance(order, dict) and order.get("assignment_id") == assignment, "authorization order mismatch")
    try:
        order_bytes = base64.b64decode(auth["order_bytes_b64"], validate=True)
    except (KeyError, ValueError) as exc:
        raise Rejected("authorization lacks valid original order bytes") from exc
    require(auth.get("order_sha256") == digest(order_bytes), "authorization order digest mismatch")
    require(parse_json(order_bytes, auth_path) == order, "authorization order bytes disagree with order object")
    # The assignment-scoped owner key prevents a second child, even if it uses
    # another UUID or attempts a second binding output.
    owner = job_root / f"{assignment}.owner"
    made_owner = False
    try:
        with owner.open("x", encoding="utf-8") as f:
            json.dump({"assignment_id": assignment, "agent_id": uid, "authorization_sha256": auth_sha,
                       "order_sha256": auth["order_sha256"]}, f, sort_keys=True)
            f.write("\n")
        made_owner = True
        binding = {"schema": 2, "assignment_id": assignment, "agent_id": uid, "job_root": str(job_root),
                   "authorization_sha256": auth_sha, "order_sha256": auth["order_sha256"],
                   "service_tier": auth["service_tier_expected"]}
        with out.open("x", encoding="utf-8") as f:
            json.dump(binding, f, sort_keys=True, indent=2); f.write("\n")
    except Exception:
        if made_owner:
            owner.unlink(missing_ok=True)
        raise
    return binding


def settle(bound_path: Path, rollout_path: Path, out: Path):
    binding = read_json(bound_path)
    require(isinstance(binding, dict), "binding must be an object")
    assignment = binding.get("assignment_id")
    require(isinstance(assignment, str) and assignment, "binding has no assignment id")
    canonical_path(out, bound_path.resolve().parent, f"{assignment}.settled.json", "settlement output")
    rollout_bytes = read_bytes(rollout_path)
    try:
        lines = rollout_bytes.decode("utf-8").splitlines()
    except UnicodeError as exc:
        raise Rejected(f"rollout is not UTF-8: {exc}") from exc
    try:
        records = [json.loads(line) for line in lines if line.strip()]
    except json.JSONDecodeError as exc:
        raise Rejected(f"invalid rollout JSONL: {exc}") from exc
    require(all(isinstance(r, dict) and isinstance(r.get("payload", {}), dict) for r in records), "rollout records and payloads must be objects")
    metas = [r["payload"] for r in records if r.get("type") == "session_meta"]
    require(len(metas) == 1 and metas[0].get("id") == binding.get("agent_id"), "rollout id does not match bound Desktop child")
    contexts = [r["payload"] for r in records if r.get("type") == "turn_context"]
    require(contexts and all(c.get("model") == "gpt-6-luna" and c.get("effort") == "high" for c in contexts), "rollout model or effort mismatch")
    applied = [r["payload"].get("thread_settings") for r in records if r["payload"].get("type") == "thread_settings_applied"]
    tiers = {"standard", "auto", "default"}
    require(applied and all(isinstance(s, dict) and s.get("model") == "gpt-6-luna" and s.get("reasoning_effort") == "high" and isinstance(s.get("service_tier"), str) and s["service_tier"].lower() in tiers for s in applied), "applied settings missing, unsupported tier, or mismatched")
    bound_tier = binding.get("service_tier")
    if bound_tier is not None:
        require(all(s["service_tier"].lower() == bound_tier.lower() for s in applied), "applied service tier differs from bound order tier")

    def scan(value, key=""):
        found = []
        if isinstance(value, dict):
            for k, v in value.items():
                lk = str(k).lower()
                if lk in {"model", "model_name", "selected_model", "requested_model"} and isinstance(v, str) and v != "gpt-6-luna":
                    found.append((lk, v))
                if lk in {"type", "reason", "event", "status"} and isinstance(v, str) and re.search(r"fallback|model[_ -]?switch|route[_ -]?change", v, re.I):
                    found.append((lk, v))
                # Inherited policy text and tool schemas mention model names
                # as documentation, not as runtime routing decisions.
                if lk not in {"content", "text", "message", "last_agent_message", "base_instructions", "tools"}:
                    found.extend(scan(v, lk))
        elif isinstance(value, list):
            for item in value:
                found.extend(scan(item, key))
        return found

    require(not any(scan(r.get("payload", {})) for r in records), "rollout contains a fallback, route switch, or non-gpt-6-luna payload model")
    done = [r["payload"] for r in records if r.get("type") == "event_msg" and r["payload"].get("type") == "task_complete"]
    require(len(done) == 1, "rollout must have exactly one task_complete")
    errors = [r for r in records if r["payload"].get("type") in {"error", "aborted", "turn_aborted", "task_failed"}]
    require(not errors, "rollout contains an error or aborted event before completion")
    msg = done[0].get("last_agent_message", "")
    require(isinstance(msg, str) and msg.strip() and assignment in msg, "task_complete does not identify this assignment")
    result = {"assignment_id": assignment, "agent_id": binding["agent_id"],
              "authorization_sha256": binding["authorization_sha256"], "order_sha256": binding["order_sha256"],
              "rollout_sha256": digest(rollout_bytes), "service_tier": applied[-1]["service_tier"],
              "task_complete": msg}
    write_new(out, result)
    return result


def relay(auth_path: Path, payload_path: Path):
    auth, auth_sha = read_json_attested(auth_path)
    require(isinstance(auth, dict), "authorization must be an object")
    assignment = auth.get("assignment_id")
    require(valid_assignment(assignment), "authorization has no valid assignment id")
    job_root = Path(auth.get("job_root", "")).resolve()
    require(auth_path.resolve() == (job_root / f"{assignment}.authorized.json").resolve(), "authorization is outside its canonical assignment path")
    binding_path = job_root / f"{assignment}.bound.json"
    binding = read_json(binding_path)
    require(isinstance(binding, dict) and binding.get("assignment_id") == assignment and binding.get("authorization_sha256") == auth_sha, "relay lacks a matching assignment binding")
    order = auth.get("order")
    require(auth.get("schema") == 1 and isinstance(order, dict) and order.get("assignment_id") == assignment, "authorization schema or order is invalid")
    try:
        order_bytes = base64.b64decode(auth["order_bytes_b64"], validate=True)
        order = parse_json(order_bytes, auth_path)
    except (KeyError, ValueError, Rejected) as exc:
        raise Rejected("authorization lacks valid original order bytes") from exc
    require(auth.get("order_sha256") == digest(order_bytes) == binding.get("order_sha256"), "relay order digest mismatch")
    require(order == auth.get("order"), "relay order object differs from verified order bytes")
    expected = order.get("message") if isinstance(order, dict) else None
    require(isinstance(expected, str) and expected and auth.get("approved_payload") == expected, "relay payload is not derived from a non-empty verified order message")
    try:
        payload = payload_path.read_bytes()
    except OSError as exc:
        raise Rejected(f"cannot read relay payload: {exc}") from exc
    require(payload == expected.encode("utf-8"), "relay payload is not byte-identical to verified order message")
    write_new(job_root / f"{assignment}.relayed", {"assignment_id": assignment, "authorization_sha256": auth_sha,
                                                     "order_sha256": auth["order_sha256"]})
    sys.stdout.buffer.write(payload)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("authorize"); a.add_argument("receipt", type=Path); a.add_argument("order", type=Path); a.add_argument("expected_order", type=Path); a.add_argument("out", type=Path)
    b = sub.add_parser("bind"); b.add_argument("authorization", type=Path); b.add_argument("agent_id"); b.add_argument("out", type=Path)
    s = sub.add_parser("settle"); s.add_argument("bound", type=Path); s.add_argument("rollout", type=Path); s.add_argument("out", type=Path)
    r = sub.add_parser("relay"); r.add_argument("authorization", type=Path); r.add_argument("payload", type=Path)
    args = p.parse_args(argv)
    try:
        if args.cmd == "authorize": result = authorize(args.receipt, args.order, args.expected_order, args.out)
        elif args.cmd == "bind": result = bind(args.authorization, args.agent_id, args.out)
        elif args.cmd == "settle": result = settle(args.bound, args.rollout, args.out)
        else: relay(args.authorization, args.payload); return 0
        print(json.dumps(result, sort_keys=True))
        return 0
    except (Rejected, OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        print(f"bridge: rejected: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
