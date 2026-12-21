import hashlib
import json
import sys
import uuid
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import bridge


def fixture(tmp_path):
    order = {"assignment_id": "fixture-1", "model": "gpt-6-luna", "reasoning_effort": "high",
             "fork_turns": "none", "fast": False, "fallback": False, "service_tier": "default", "message": "Work on fixture-1"}
    raw = json.dumps(order, indent=2).encode()
    (tmp_path / "order.json").write_bytes(raw)
    (tmp_path / "expected.json").write_bytes(raw)
    h = bridge.offload_artifact_digest("order.json", raw)
    receipt = {"assignment_id": "fixture-1", "state": "verified", "recovery": {"state": "verified"},
               "paths": ["order.json"], "artifact_sha256": h,
               "fixed_verification": {"status": "passed", "check_exit_code": 0, "artifact_sha256": h}}
    (tmp_path / "receipt.json").write_text(json.dumps(receipt))
    return tmp_path / "receipt.json", tmp_path / "order.json", tmp_path / "expected.json"


def authorize_and_bind(tmp_path):
    receipt, order, expected = fixture(tmp_path)
    auth = tmp_path / "fixture-1.authorized.json"
    bridge.authorize(receipt, order, expected, auth)
    uid = str(uuid.uuid4())
    bound = tmp_path / "fixture-1.bound.json"
    bridge.bind(auth, uid, bound)
    return receipt, order, expected, auth, bound, uid


def test_happy_path_and_host_relay(tmp_path):
    receipt, order, expected = fixture(tmp_path)
    auth = tmp_path / "fixture-1.authorized.json"
    bridge.authorize(receipt, order, expected, auth)
    uid = str(uuid.uuid4())
    bound = tmp_path / "fixture-1.bound.json"
    bridge.bind(auth, uid, bound)
    with pytest.raises(bridge.Rejected):
        bridge.relay(auth, tmp_path / "missing")
    payload = tmp_path / "payload"
    payload.write_bytes(b"Work on fixture-1")
    bridge.relay(auth, payload)


@pytest.mark.parametrize("mutator", [
    lambda r, o: r.update(state="running"),
    lambda r, o: r["recovery"].update(state="failed"),
    lambda r, o: r["fixed_verification"].update(status="failed"),
    lambda r, o: r.update(artifact_sha256="0" * 64),
    lambda r, o: o.update(model="gpt-6-mini"),
    lambda r, o: o.update(reasoning_effort="low"),
    lambda r, o: o.update(fast=True),
    lambda r, o: o.update(fallback=True),
])
def test_rejects_receipt_and_order_tampering(tmp_path, mutator):
    receipt, order, expected = fixture(tmp_path)
    r = json.loads(receipt.read_text()); o = json.loads(order.read_text())
    mutator(r, o)
    receipt.write_text(json.dumps(r)); order.write_text(json.dumps(o))
    with pytest.raises((bridge.Rejected, ValueError)):
        bridge.authorize(receipt, order, expected, tmp_path / "out.json")


def test_rejects_replay_and_bind_collision(tmp_path):
    receipt, order, expected = fixture(tmp_path)
    auth = tmp_path / "fixture-1.authorized.json"
    bridge.authorize(receipt, order, expected, auth)
    uid = str(uuid.uuid4()); bound = tmp_path / "fixture-1.bound.json"
    bridge.bind(auth, uid, bound)
    with pytest.raises(FileExistsError):
        bridge.bind(auth, uid, bound)
    moved = tmp_path / "other-job"; moved.mkdir()
    copied = moved / auth.name; copied.write_bytes(auth.read_bytes())
    with pytest.raises(bridge.Rejected):
        bridge.bind(copied, str(uuid.uuid4()), moved / "fixture-1.bound.json")


def test_admission_is_assignment_scoped_and_outputs_are_canonical(tmp_path):
    receipt, order, expected = fixture(tmp_path)
    with pytest.raises(bridge.Rejected):
        bridge.authorize(receipt, order, expected, tmp_path / "elsewhere" / "fixture-1.authorized.json")
    auth = tmp_path / "fixture-1.authorized.json"
    bridge.authorize(receipt, order, expected, auth)
    with pytest.raises(bridge.Rejected):
        bridge.authorize(receipt, order, expected, tmp_path / "other.json")
    with pytest.raises(bridge.Rejected):
        bridge.bind(auth, str(uuid.uuid4()), tmp_path / "other.bound.json")
    bridge.bind(auth, str(uuid.uuid4()), tmp_path / "fixture-1.bound.json")
    with pytest.raises((bridge.Rejected, FileExistsError)):
        bridge.bind(auth, str(uuid.uuid4()), tmp_path / "fixture-1.bound.json")


@pytest.mark.parametrize("exit_code", [False, 0.0, "0"])
def test_check_exit_code_requires_integer_zero(tmp_path, exit_code):
    receipt, order, expected = fixture(tmp_path)
    r = json.loads(receipt.read_text())
    r["fixed_verification"]["check_exit_code"] = exit_code
    receipt.write_text(json.dumps(r))
    with pytest.raises(bridge.Rejected):
        bridge.authorize(receipt, order, expected, tmp_path / "fixture-1.authorized.json")


def test_relay_derives_payload_from_bound_verified_order_once(tmp_path, capsys):
    _, _, _, auth, _, _ = authorize_and_bind(tmp_path)
    payload = tmp_path / "payload"
    payload.write_text("Work on fixture-1")
    bridge.relay(auth, payload)
    if capsys.readouterr().out != "Work on fixture-1":
        pytest.fail("relay output did not match the verified order message")
    with pytest.raises(bridge.Rejected, match="overwrite"):
        bridge.relay(auth, payload)


def test_relay_rejects_mutable_approval_and_payload_drift(tmp_path):
    _, _, _, auth, _, _ = authorize_and_bind(tmp_path)
    payload = tmp_path / "payload"
    payload.write_text("Work on fixture-1")
    original = auth.read_bytes()
    doc = json.loads(original)
    doc["approved_payload"] = "different unverified text"
    auth.write_text(json.dumps(doc))
    with pytest.raises(bridge.Rejected):
        bridge.relay(auth, payload)
    auth.write_bytes(original)
    doc = json.loads(original)
    doc["order"]["message"] = "different unverified text"
    doc["order_bytes_b64"] = __import__("base64").b64encode(json.dumps(doc["order"]).encode()).decode()
    doc["order_sha256"] = bridge.digest(__import__("base64").b64decode(doc["order_bytes_b64"]))
    auth.write_text(json.dumps(doc))
    with pytest.raises(bridge.Rejected):
        bridge.relay(auth, payload)


def test_settle_requires_exact_rollout_identity_tier_and_completion(tmp_path):
    receipt, order, expected = fixture(tmp_path)
    auth = tmp_path / "fixture-1.authorized.json"; bridge.authorize(receipt, order, expected, auth)
    uid = str(uuid.uuid4()); bound = tmp_path / "fixture-1.bound.json"; bridge.bind(auth, uid, bound)
    rollout = tmp_path / "rollout.jsonl"
    rows = [
        {"type": "session_meta", "payload": {"id": uid}},
        {"type": "turn_context", "payload": {"model": "gpt-6-luna", "effort": "high"}},
        {"type": "event_msg", "payload": {"type": "thread_settings_applied", "thread_settings": {"model": "gpt-6-luna", "reasoning_effort": "high", "service_tier": "default"}}},
        {"type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": "Completed fixture-1"}},
    ]
    rollout.write_text("\n".join(map(json.dumps, rows)))
    bridge.settle(bound, rollout, tmp_path / "fixture-1.settled.json")
    rows[2]["payload"]["thread_settings"]["service_tier"] = "auto"
    rollout.write_text("\n".join(map(json.dumps, rows)))
    with pytest.raises(bridge.Rejected):
        bridge.settle(bound, rollout, tmp_path / "fixture-1.settled.json")


@pytest.mark.parametrize("mutate", [
    lambda rows: rows.append({"type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": "Completed fixture-1"}}),
    lambda rows: rows.insert(2, {"type": "other", "payload": {"reason": "model fallback occurred"}}),
    lambda rows: rows.insert(2, {"type": "other", "payload": {"selected_model": "gpt-6-mini"}}),
    lambda rows: rows.insert(2, {"type": "event_msg", "payload": {"type": "turn_aborted"}}),
    lambda rows: rows.insert(0, {"type": "other", "payload": []}),
])
def test_settle_rejects_ambiguous_or_unsafe_rollout_events(tmp_path, mutate):
    receipt, order, expected = fixture(tmp_path)
    auth = tmp_path / "fixture-1.authorized.json"
    bridge.authorize(receipt, order, expected, auth)
    uid = str(uuid.uuid4())
    bound = tmp_path / "fixture-1.bound.json"
    bridge.bind(auth, uid, bound)
    rows = [
        {"type": "session_meta", "payload": {"id": uid}},
        {"type": "turn_context", "payload": {"model": "gpt-6-luna", "effort": "high"}},
        {"type": "event_msg", "payload": {"type": "thread_settings_applied", "thread_settings": {"model": "gpt-6-luna", "reasoning_effort": "high", "service_tier": "default"}}},
        {"type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": "Completed fixture-1"}},
    ]
    mutate(rows)
    rollout = tmp_path / "rollout.jsonl"
    rollout.write_text("\n".join(map(json.dumps, rows)))
    with pytest.raises(bridge.Rejected):
        bridge.settle(bound, rollout, tmp_path / "fixture-1.settled.json")
