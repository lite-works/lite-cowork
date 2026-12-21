# Lite Cowork application host

The [LiteApp v1 contract](https://github.com/stancsz/lite-cowork-apps/blob/codex/standalone-apps/docs/liteapp-v1.md) lives in the companion repository. Core lists installed apps via GET /api/apps/catalog. POST /api/apps/open accepts an optional appId. Without an ID the user opens the library. The launcher forwards a selected signed package to the CLI-only package endpoint. Installed app code and provider keys do not belong in the catalog. Office editing must work without the companion.
