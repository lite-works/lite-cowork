# Offload Desktop bridge

This repo-local Python 3.11+ CLI reads an actual verified Offload receipt file, validates Offload's path-framed artifact fingerprint against the original order bytes, and requires a byte-for-byte caller-approved order. It records both the Offload fingerprint and raw order SHA-256. New authorization is tied to the directory containing the original live order and is admitted once per assignment. Authorization, binding, owner, relay marker, and settlement paths are fixed to that directory and assignment ID. One Codex Desktop child UUID can bind; the host can relay the verified order message once after binding. The relay payload is reconstructed from the attested order bytes on every read. The bridge never launches a worker.

The bridge rejects changed receipts, order or hash mismatch, non-verified recovery, altered model/effort, Fast or fallback, scope mismatch, duplicate admission or binding, replay into another assignment directory, changed authorization bytes, payload drift, unsupported tier, missing rollout identity, changed runtime settings, duplicate or failed completion, and malformed rollout records. The applied local service tier is recorded from `thread_settings_applied`; provider-side request telemetry is not available here. Existing valid binding files can still be settled, including bindings created before this bridge update.

## Commands

```powershell
py -3 tests\offload\bridge.py authorize <live-receipt.json> <dispatch\native-order.json> <caller-approved-order.json> <dispatch\<assignment>.authorized.json>
py -3 tests\offload\bridge.py bind <dispatch\<assignment>.authorized.json> <Desktop-child-session-uuid> <dispatch\<assignment>.bound.json>
py -3 tests\offload\bridge.py relay <dispatch\<assignment>.authorized.json> <payload.txt>
py -3 tests\offload\bridge.py settle <dispatch\<assignment>.bound.json> <Codex-rollout.jsonl> <dispatch\<assignment>.settled.json>
py -3 -m pytest -q tests\offload\test_bridge.py
py -3 -O -m pytest -q tests\offload\test_bridge.py
```

Use the same directory for the live order and all bridge state. The first successful authorization creates `<assignment>.admitted`; do not delete or reuse it. A failed later step requires investigation rather than a second authorization. Store input receipts/orders read-only. The caller must provide the exact order it approved. This is an integrity bridge, not a signature or authenticated receipt verifier, so its receipt source must remain trusted. Local-user tampering with state files and live provider-side tier telemetry are outside its evidence.
