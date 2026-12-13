# Lite Cowork mini-app SDK (0.3.0)

Mini apps are trusted publisher-signed packages served from the same origin under `/miniapps/{id}/`. They run with host access, not in an untrusted-code sandbox. Install only packages from publishers you trust. The SDK has no runtime dependencies and uses native DOM elements, so it can also be mounted as a small island inside an existing application.

## SDK API

Import from `miniapps/sdk/index.ts`:

```ts
import { Button, Text, View, defineApp, definePage, getLanguage, lile, mountApp } from "../sdk/index";

const page = definePage({
  title: { en: "Example", "zh-CN": "示例" },
  render(context) {
    return View({ children: [Text({ children: "Hello" }), Button({ children: "Next", onClick: () => context.navigate("next") })] });
  },
  onLoad(context) { context.storage.set("ready", "yes"); },
  onShow() {},
  onHide() {},
  onUnload() {},
});

const next = definePage({
  title: { en: "Next", "zh-CN": "下一页" },
  render(context) { return Button({ children: "Home", onClick: () => context.navigate("home") }); },
});
const app = defineApp({ id: "example", initialPage: "home", pages: { home: page, next } });
const unmount = mountApp(app, { root: document.querySelector("#app")! });
```

`definePage` supports `title`, `render`, and `onLoad`, `onShow`, `onHide`, and `onUnload`. Page render returns a native DOM `Node` or text/number (arrays are supported). The mount function returns a disposer. Page lifecycle callbacks receive `MiniAppContext`: app/page IDs, root, `getLanguage()`, navigation, and app-scoped string storage. `context.storage` uses the `lile:miniapp:{id}:` local storage namespace; its `clear()` removes only keys in that app namespace.

The DOM component helpers are `View`, `Text`, `Button`, and `Input`. They return native elements, accept `children`, and support standard attributes via their typed options. `Button` supports `onClick`, `disabled`, `type`, `className`, `testId`, and `ariaLabel`; `Input.onInput` receives the current string value and browser event.

`getLanguage()` returns `en` or `zh-CN`; `onLanguageChange(listener)` returns an unsubscribe function. In an iframe, the SDK accepts only `{type:"lile:language",language:"en"|"zh-CN"}` messages sent by its same-origin parent. It initializes from the document language when standalone. `postToHost(message)` sends structured-cloneable messages to the same-origin parent with a locked origin and returns whether it could post.

## Host bridge

The named `lile` export provides host capabilities and capsule navigation:

| API | Behavior |
| --- | --- |
| `lile.navigateTo(pageId)` / `lile.navigateBack()` | Push or pop the SDK page stack. |
| `lile.close()` | Request that the host close the capsule. |
| `lile.onBack(fn)` | Register a back handler. Return `true` when the mini app handled Back; otherwise the host can return to the library. Returns an unsubscribe function. |
| `lile.onBeforeClose(fn)` | Register an exit guard, such as saving a draft. Return `false` to keep the capsule open; return `true` to allow exit. Returns an unsubscribe function. |
| `lile.storage.get(key)` / `set(key, value)` | Read or write app-scoped JSON data in host storage. The package manifest must request the `storage` permission. |
| `lile.request(url)` | Fetch text from an HTTPS host allowed by the signed package manifest. The manifest must request `request`; host checks the URL, redirects, public address, and content size/type. |
| `lile.ai.generate(prompt)` | Request text generation. The manifest must request `ai`; the mini app must obtain the user's consent before sending story content. Requests may incur charges. |
| `lile.openExternal(url)` | Ask the host to open an external link. |
| `lile.documents.create({title, body, sources?})` | Ask the host to create a Word document. Use only after the user approves the exact content. |
| `lile.clipboard.writeText(text)` | Ask the host to copy text after the user approves it. |

Host requests use a same-origin message channel and are rejected when the package lacks the required permission. Keep consent and review in the product flow; an SDK permission alone is not user consent.

## Build the counter example

No install step is required. The script reuses the existing esbuild package:

```powershell
node .\miniapps\counter\build.mjs
```

The output is ignored at `build/counter/dist/`. It contains a relative `index.html`, bundled `assets/app.js`, and manifest. To package it with the host's signer, pass `-root build/counter` and `-manifest miniapps/counter/manifest.json` to `lile-pack`. The counter persists its value across relaunches. Its increment and reset buttons expose `data-testid="increment"` and `data-testid="reset"` and localized accessible names.

## Ecommerce Assistant

[English](ecommerce/Guide.en.md) · [简体中文](ecommerce/Guide.zh-CN.md)

Run `node miniapps/ecommerce/test.mjs` after installing web dependencies. Sign the independent package with `pwsh -NoProfile -File installer/miniapps.ps1 -Apps ecommerce`. The result installs on the Windows 0.3.0 host without a host rebuild. See [installed checks](../docs/verification.md).
