# Lite IO (optional local capability)

Lite IO lets an AI task read a selected Windows window, a Chrome tab or both.
It starts disabled. **Starting a task shares the selected content with your
configured AI service.** Use non-sensitive targets. Approved actions take
effect immediately, even if you later discard the task's file changes.

Only the local Windows host can install Lite IO or approve an action.
Tasks have access to three tools for observing, requesting actions and verifying results.

## Try a task

1. Open **Settings → Capabilities → Lite IO**. Paste the full path of the
   Windows preview ZIP and its trusted SHA-256. Choose **Install**.
2. Turn on **Computer Use**, **Browser Use** or both. For Windows, install
   Cua Driver on PATH and restart Cowork. For Chrome, use Node.js 22.12+
   and allow the connection to the intended Chrome profile. Use
   **Check connection** to refresh prerequisite status.
3. Open **Need AI help?** and choose a work folder. Use a configured AI
   service and Docker Desktop running Linux containers. Select the window
   or tab to share for this task.
4. For a first run, choose a disposable form. Ask “Fill the Name field with
   Test 42 and verify it. Do not submit.” Review the target and value before
   choosing **Allow once**. **Deny** leaves that action unexecuted.
5. If the target changes, stop and select it again. If a result is uncertain,
   inspect the target before asking for another action.

## What the user does

1. **Install a reviewed package.** The panel asks for an absolute path of a
   local preview archive and the sha256 digest from a trusted source. The
   host verifies the digest, unpacks the archive safely, checks every payload
   hash in `security/SHA256SUMS.txt`, refuses a file the package did not
   declare and keeps the pinned archive beside the payload so a repair never
   needs a second download.
2. **Enable a surface.** Computer use needs the Cua Driver, browser use needs
   Node.js and a local Chrome. A missing dependency is reported and the
   surface stays off.
3. **Choose a target.** The window list and the tab list are enumerated only
   when the user asks for them. A target is an opaque identifier; the host
   keeps the address and the page.
4. **Approve every action.** A task may ask for one action at a time. The
   host shows the surface, the control, the action and the value, and waits
   for a decision. One decision covers exactly one action. A decision that is
   not made stops the action.

## The host routes

| Route | Purpose |
| --- | --- |
| `GET /api/lite-io` | The state: installed, version, enabled surfaces, issues, rollback, pending approvals. |
| `POST /api/lite-io` | `install`, `repair`, `rollback`, `uninstall`, `configure`, `check`, `approve`, `deny`. |
| `GET /api/lite-io/targets?surface=desktop\|browser` | The local targets of one surface. |

The install body is `{action, path, sha256}`. The configure body is
`{action, computer, browser}`. The decision body is `{action, id}`.

## How a task reaches a target

```
engine (Claude or Codex, inside the isolated container)
  -> MCP stdio shim  (runtime/mcp-shim.cjs, three tools only)
  -> local relay     (127.0.0.1:8787 inside the container)
  -> Docker stdio    (the channel the task already uses)
  -> host broker     (internal/liteio, per task)
  -> local helper    (lite-io host-mcp, one child per task)
```

The broker keeps the permit. The model never sees a permit and never sees a
ticket: the shim offers `lite_io_observe`, `lite_io_verify` and
`lite_io_act`, and the broker answers them. `lite_io_act` asks the user
first, authorizes the exact action on the host and returns the fresh state.
The ticket of the host stays on the host.

The helper is started with the target of the task:

| Surface | Environment |
| --- | --- |
| Desktop | `LITE_IO_WINDOW_PID`, `LITE_IO_WINDOW_ID` |
| Browser | `LITE_IO_ORIGIN`, `LITE_IO_PAGE_ID`, and either `LITE_IO_CHROME=auto` or an explicitly configured loopback `LITE_IO_CDP_PORT` |

One helper serves the whole task, so the driver of a surface stays warm. The
child and every process it started are closed when the task ends, is
cancelled or is stopped.

## Safety rules

- The archive is pinned by digest and unpacked without links, absolute paths
  or parent paths.
- Only the files the host owns are removed on uninstall.
- A repair that fails leaves the previous version usable.
- A task may only use the surfaces the user selected and enabled. The
  container cannot approve an action; the approval route is not reachable
  from the task.
- Every approval is consumed by its decision, so a replay never reaches a
  second action.

## Checks

```powershell
go test ./internal/liteio/ ./internal/server/
```

The package tests cover the pinned digest, an undeclared payload file, an
unsafe archive, a repeated install, a repair, a rollback, an uninstall, the
missing dependency, the consent round trip, the denied action and the
opaque target identifiers. The server tests cover the route contract that
the settings panel reads.
