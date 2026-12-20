# Scheduled tasks

Lite Cowork can keep local task definitions and run them while the app is
open. The definitions and the run history live on this computer in
`schedules.sqlite` beside the other host state, so they survive a restart.

## HTTP API

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| `GET` | `/api/schedules` | — | `{"schedules": [...]}` |
| `POST` | `/api/schedules` | definition | the created schedule |
| `POST` | `/api/schedules/{id}/run` | — | `{"ok": true, "run": {...}}` |
| `POST` | `/api/schedules/{id}/toggle` | — | the updated schedule |
| `DELETE` | `/api/schedules/{id}` | — | `{"ok": true, "id": "..."}` |

A definition is:

```json
{
  "name": "Daily News",
  "kind": "app",
  "prompt": "",
  "appId": "news",
  "action": "daily-news",
  "config": {"region": "Calgary", "count": 5},
  "cadence": "daily",
  "time": "08:00",
  "enabled": true
}
```

- `kind` is `prompt` or `app`. A prompt schedule needs a `prompt`, an app
  schedule needs an `appId`.
- `cadence` is `once`, `daily` or `weekly`. A weekly schedule repeats on the
  weekday of its creation, unless the request carries an explicit `weekday`
  from 0 (Sunday) to 6 (Saturday).
- `time` is a local time of day as `HH:MM`.
- `enabled` is optional and defaults to true.

A schedule answers with `nextRun`, `lastRun`, `lastError`, `flow` and `result`
next to its definition.

## The runner

- The host checks the schedules every 20 seconds while it is open.
- When the host starts again, every schedule whose run was missed while the
  host was closed runs once. The next run moves forward before the work
  starts, so a missed run never becomes a duplicate.
- A schedule never runs twice at the same time. A run that is still in flight
  blocks a second one, and a manual run through `/api/schedules/{id}/run`
  refuses to start while another run is active.
- A run that was in flight when the host closed is marked `interrupted` in the
  run history on the next start.
- `once` schedules have no further run after they ran.

## App actions through the companion bridge

An app schedule runs through the automation bridge of the companion suite. The
contract of the bridge lives in the repository of the apps suite, in
`docs/automation-bridge.md`.

The host of the Core repository:

1. reads the endpoint file and the local bearer of the companion from the data
   directory of the companion. The default is
   `%LOCALAPPDATA%\lite-cowork-apps\data`; `LILE_APPS_DATA_DIR` and
   `LITE_COWORK_APPS_DATA_DIR` point at another one, for example a companion
   that runs with its own `LILE_DATA_DIR`. The bearer never reaches a log
   line or an error message.
2. starts the companion with the trusted launcher and the existing
   `openApps` path when no endpoint file is there yet, and waits at most 30
   seconds for the companion to publish its endpoint.
3. refuses an endpoint that does not point to this machine, because the
   companion accepts the bearer only for a direct loopback request.
4. calls `POST /api/automation/actions/{appId}` with the bearer and the body
   `{"action": ..., "config": {...}}` of the schedule.

The answer of the companion becomes the outcome of the run:

| Answer of the companion | Result of the schedule |
| --- | --- |
| `200` with `ok: true` | `result` of the schedule and the `flow` of the card |
| `200` with `ok: false` | the `error` of the answer becomes `lastError`, the `flow` is kept |
| `400` | the reason of the answer, or the refusal of the request |
| `403` | the answer did not come from this machine |
| `409` | the app already runs an action, the companion holds one run per app |

A run of an app that is not installed therefore fails with the reason of the
companion, for example `the app is not installed`.

## Prompt schedules

A prompt schedule runs in the Core host: it becomes a host task in the default
workspace and the run history keeps the task id, the outcome and the last
output of the task.

