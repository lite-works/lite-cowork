# Local browser authentication

This package authenticates the Windows single-user Lite Cowork host and its local PWA.
It uses only the Go standard library. Remote browser pairing and remote API
access are outside this local-only flow.

## Requirements and setup

- Windows host running the Lite Cowork server.
- Go 1.26 or newer for building and running package checks.
- The host listens only on loopback at the port passed to `pairing.New`.
- A per-user state directory, such as `%LOCALAPPDATA%\Lile\pairing`, whose
  Windows ACL permits only the signed-in user and local administrators. The
  directory stores the CLI bearer and browser-session hashes.

Construct the manager and wrap the existing handler:

```go
manager, err := pairing.New(stateDir, port)
if err != nil {
    return err
}
handler := manager.Wrap(appHandler)
```

Use `manager.Token()` only for local CLI calls. Never place it in a browser URL
or expose it to browser JavaScript. The browser receives a separate short-lived
token from `manager.Bootstrap()` or from the authenticated CLI endpoint below.

## Browser bootstrap

The launcher calls `manager.Bootstrap()` and opens
`http://localhost:<port>/#local=<ephemeral-token>`. The PWA reads the fragment,
removes it from the address bar, and sends this request:

```http
POST /api/auth/local
Origin: http://localhost:<port>
Content-Type: application/json

{"token":"<ephemeral-token>"}
```

Expected result: HTTP 200, an `{ "ok": true }` JSON body, and a persistent
`HttpOnly`, `Secure`, `SameSite=Strict` session cookie. The PWA then clears the
token from memory. The browser endpoint accepts only a token issued by
`Bootstrap()` or `/api/bootstrap`; it rejects the long-lived `manager.Token()`.
Bootstrap tokens expire after five minutes, can be redeemed once, and are held
only in memory, so a host restart invalidates them.

For launcher automation or browser tests, mint an ephemeral token over the
local authenticated CLI route:

```http
POST /api/bootstrap
Host: localhost:<port>
Authorization: Bearer <manager.Token()>
```

Expected result: HTTP 200 and `{ "token": "<ephemeral-token>" }`. Open the
local PWA with that returned value in the fragment and complete the browser
request above. `/api/bootstrap` requires a direct loopback request to the exact
configured port and the CLI bearer. It does not require a browser `Origin`.

## Local API access

Static `GET` and `HEAD` requests are public so the PWA can load before login.
All other `/api/*` requests pass to the host handler only after one of these
checks:

- A direct loopback CLI request to the exact configured port uses
  `Authorization: Bearer <manager.Token()>`. CLI calls may omit `Origin`.
- A browser request has a valid session cookie. State-changing requests require
  an exact same-origin `Origin`. Browser `GET` and `HEAD` may omit `Origin` only
  when `Sec-Fetch-Site: same-origin` is present.

`POST /api/auth/logout` requires an authenticated browser session and a valid
same-origin check. It revokes the current session and expires the cookie. Session
cookies are valid for 30 days and are stored as hashes in `sessions.json`, so
they survive host restarts and can be revoked by logging out.

## Verification

The package's automated smoke and abuse checks run with:

```powershell
go test ./internal/pairing
```

The tests verify that a CLI can mint an ephemeral browser token, the long-lived
CLI bearer cannot log in through the browser route, a browser token is one-use
and expires, wrong ports and forwarded requests are denied, authenticated CLI
GET/POST calls pass through without an `Origin`, same-origin browser requests
work, sessions survive restart, and logout revokes them.

Manual fresh-browser check: start the local host, use the launcher-provided
`/#local=...` link, and confirm login returns 200 with the session cookie. In
developer tools, confirm the fragment is removed and the bootstrap token is not
sent on later API requests. Log out, retry an authenticated API route, and
confirm it returns 401.

## Recovery

The manager changes only its private state directory. To rotate the CLI bearer,
stop Lite Cowork and remove `local.token`; the next start creates a new random bearer.
To sign out all browser sessions, stop Lite Cowork and remove `sessions.json`; the next
start loads no browser sessions. Keep the directory ACL private during recovery.

Common diagnostics:

| Symptom | Check | Repair |
| --- | --- | --- |
| Browser bootstrap returns 401 | Confirm the fragment came from `manager.Bootstrap()` or `/api/bootstrap`, has not expired, and has not already been used. | Mint a fresh token and reopen the local launcher URL. |
| Browser bootstrap returns 403 | Confirm the browser URL uses `localhost` or a loopback IP, the port matches `pairing.New`, and `Origin` exactly matches the browser URL authority. | Open the direct local URL and bypass HTTP proxies. |
| API returns 401 after restart | Confirm `sessions.json` remains in the same private state directory and the session has not expired or been logged out. | Restore the original state directory or authenticate the browser again. |
| Startup reports invalid `local.token` | Check that the token file was not edited or truncated. | Stop Lite Cowork, remove only `local.token`, restart, then read the newly generated CLI bearer through the launcher. |
