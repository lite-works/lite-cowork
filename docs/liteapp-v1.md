# Lite Cowork application host

The [LiteApp v1 contract](https://github.com/stancsz/lite-cowork-apps/blob/main/docs/liteapp-v1.md) lives in the companion repository. Core lists installed apps via GET /api/apps/catalog. POST /api/apps/open accepts an optional appId. Without an ID the user opens the library. The launcher forwards a selected signed package to the CLI-only package endpoint. Installed app code and provider keys do not belong in the catalog. Office editing must work without the companion.

## Composer bridge

Core can run a turn of its own composer for an installed application, so a LiteApp uses the AI service, the model and the attachments of the host instead of a second credential of its own. The credential never leaves Core.

The local route is `POST /api/apps/composer`. A JSON body carries `appId`, `prompt` and `attachments` with base64 data. A multipart body carries the fields `appId` and `prompt` and one `attachment` file per attached file, the same fields a composer task uses. The answer is `{"appId": "...", "text": "...", "model": "..."}`.

The companion reaches the same bridge over the named pipe of Core. It sends the operation `composer` with its instance, its grant, the application id, the prompt and the attachments, and it receives `{"ok": true, "text": "...", "model": "..."}` or `{"ok": false, "error": "..."}`. Only the companion that holds the open grant of the application may ask for a turn.

The rules of the bridge: the application must be installed and its signed package must be present; the prompt holds at most 64 KiB; at most four attached files are accepted, each of at most 16 MiB and 32 MiB in total; only text files are sent to the AI service; the answer holds at most 4 MiB. The files reach the model as untrusted data.