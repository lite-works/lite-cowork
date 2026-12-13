# Lile mini-app SDK

Mini-apps are trusted static packages served from the same origin under `/miniapps/{id}/`. The SDK has no runtime dependencies and uses native DOM elements so it can also be mounted as a small island inside an existing application.

## SDK API

Import from `miniapps/sdk/index.ts`:

```ts
import { Button, Text, View, defineApp, definePage, mountApp } from "../sdk/index";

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

## Build the counter example

No install step is required. The script reuses the existing esbuild package:

```powershell
node .\miniapps\counter\build.mjs
```

The output is ignored at `build/counter/dist/`. It contains a relative `index.html`, bundled `assets/app.js`, and manifest. To package it with the host's signer, pass `-root build/counter` and `-manifest miniapps/counter/manifest.json` to `lile-pack`. The counter persists its value across relaunches. Its increment and reset buttons expose `data-testid="increment"` and `data-testid="reset"` and localized accessible names.
