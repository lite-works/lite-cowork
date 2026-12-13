/** Small dependency-free DOM SDK for trusted, same-origin Lite Cowork mini-apps. */

export type Language = "en" | "zh-CN";
export type Localized = string | Partial<Record<Language, string>>;
export type Child = Node | string | number | null | undefined | Child[];

export interface MiniAppContext {
  readonly appId: string;
  readonly pageId: string;
  readonly root: HTMLElement;
  readonly storage: ScopedStorage;
  getLanguage(): Language;
  navigate(pageId: string): void;
}

export interface ScopedStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  clear(): void;
}

export interface PageDefinition {
  title: Localized | ((language: Language) => string);
  render(context: MiniAppContext): Child;
  onLoad?(context: MiniAppContext): void;
  onShow?(context: MiniAppContext): void;
  onHide?(context: MiniAppContext): void;
  onUnload?(context: MiniAppContext): void;
}

export interface AppDefinition {
  id: string;
  pages: Record<string, PageDefinition>;
  initialPage: string;
}

export interface MountOptions {
  root: HTMLElement;
  initialPage?: string;
}

export function definePage(page: PageDefinition): PageDefinition {
  return page;
}

export function defineApp(app: AppDefinition): AppDefinition {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(app.id)) throw new Error("Invalid mini-app id");
  if (!app.pages[app.initialPage]) throw new Error(`Unknown initial page: ${app.initialPage}`);
  return app;
}

function normalizeLanguage(value: unknown): Language | null {
  if (value === "en" || value === "zh-CN") return value;
  return null;
}

function languageFromDocument(): Language {
  let locale = document.documentElement.lang;
  try {
    if (window.parent !== window && window.parent.location.origin === location.origin) {
      locale = window.parent.document.documentElement.lang || locale;
    }
  } catch { /* A cross-origin embed cannot supply the app preference. */ }
  return locale.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

let language: Language = languageFromDocument();
const languageListeners = new Set<(next: Language) => void>();

export function getLanguage(): Language {
  return language;
}

export function onLanguageChange(listener: (next: Language) => void): () => void {
  languageListeners.add(listener);
  return () => languageListeners.delete(listener);
}

function acceptLanguage(next: Language): void {
  if (language === next) return;
  language = next;
  document.documentElement.lang = next;
  for (const listener of [...languageListeners]) listener(next);
}

if (typeof window !== "undefined") {
  window.addEventListener("message", (event: MessageEvent) => {
    if (window.parent === window || event.source !== window.parent || event.origin !== window.location.origin) return;
    const data = event.data as { type?: unknown; language?: unknown } | null;
    if (data?.type === "lile:language") {
      const next = normalizeLanguage(data.language);
      if (next) acceptLanguage(next);
    }
  });
}

/** Send a plain structured-clone message to the same-origin host only. */
export function postToHost(message: unknown): boolean {
  if (typeof window === "undefined" || window.parent === window) return false;
  try {
    window.parent.postMessage(message, window.location.origin);
    return true;
  } catch {
    return false;
  }
}

export function View(props: { children?: Child; className?: string; role?: string; ariaLabel?: string; testId?: string } = {}): HTMLDivElement {
  const element = document.createElement("div");
  if (props.className) element.className = props.className;
  if (props.role) element.setAttribute("role", props.role);
  if (props.ariaLabel) element.setAttribute("aria-label", props.ariaLabel);
  if (props.testId) element.dataset.testid = props.testId;
  append(element, props.children);
  return element;
}

export function Text(props: { children?: Child; as?: "span" | "p" | "h1" | "h2" | "label"; className?: string; testId?: string } = {}): HTMLElement {
  const element = document.createElement(props.as ?? "span");
  if (props.className) element.className = props.className;
  if (props.testId) element.dataset.testid = props.testId;
  append(element, props.children);
  return element;
}

export function Button(props: { children?: Child; onClick?: (event: MouseEvent) => void; disabled?: boolean; className?: string; testId?: string; ariaLabel?: string; type?: "button" | "submit" | "reset" }): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = props.type ?? "button";
  element.disabled = props.disabled ?? false;
  if (props.className) element.className = props.className;
  if (props.testId) element.dataset.testid = props.testId;
  if (props.ariaLabel) element.setAttribute("aria-label", props.ariaLabel);
  if (props.onClick) element.addEventListener("click", props.onClick);
  append(element, props.children);
  return element;
}

export function Input(props: { value?: string; type?: string; placeholder?: string; label?: string; className?: string; testId?: string; onInput?: (value: string, event: InputEvent) => void }): HTMLInputElement {
  const element = document.createElement("input");
  element.type = props.type ?? "text";
  if (props.value !== undefined) element.value = props.value;
  if (props.placeholder) element.placeholder = props.placeholder;
  if (props.label) element.setAttribute("aria-label", props.label);
  if (props.className) element.className = props.className;
  if (props.testId) element.dataset.testid = props.testId;
  if (props.onInput) element.addEventListener("input", (event) => props.onInput?.(element.value, event as InputEvent));
  return element;
}

function append(parent: HTMLElement, child: Child): void {
  if (child === null || child === undefined) return;
  if (Array.isArray(child)) {
    for (const item of child) append(parent, item);
  } else if (child instanceof Node) {
    parent.append(child);
  } else {
    parent.append(document.createTextNode(String(child)));
  }
}

function scopedStorage(appId: string): ScopedStorage {
  const prefix = `lile:miniapp:${appId}:`;
  return {
    get: (key) => localStorage.getItem(prefix + key),
    set: (key, value) => localStorage.setItem(prefix + key, value),
    remove: (key) => localStorage.removeItem(prefix + key),
    clear: () => {
      const keys: string[] = [];
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key?.startsWith(prefix)) keys.push(key);
      }
      keys.forEach((key) => localStorage.removeItem(key));
    },
  };
}

function localizedTitle(title: PageDefinition["title"], current: Language): string {
  if (typeof title === "function") return title(current);
  return typeof title === "string" ? title : title[current] ?? title.en ?? title["zh-CN"] ?? "Lite Cowork mini-app";
}

/** Mount a page lifecycle host. Calling the returned function unmounts the active page. */
type ArticleDocument = { title: string; body: string; sources?: string[] };
type ExitGuard = () => boolean | Promise<boolean>;
let guard: ExitGuard | undefined;
let handleBack: (() => boolean) | undefined;
let router: { push(id: string): void; pop(): boolean } | undefined;
let exiting = false;

// Message ports bind replies to one call, including when an iframe is replaced.
function invoke<T>(method: string, args: Record<string, unknown>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (window.parent === window) return reject(new Error("Host unavailable"));
    const {port1, port2} = new MessageChannel();
    const timer = setTimeout(() => {
      port1.close();
      reject(new Error("Request timed out"));
    }, method === "documents.create" ? 600000 : 150000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      port1.close();
      if (data?.ok) resolve(data.value as T);
      else reject(new Error(data?.error || "Request failed"));
    };
    window.parent.postMessage({ type: "lile:invoke", method, args }, location.origin, [port2]);
  });
}

async function leave(action: "back" | "close") {
  if (exiting) return;
  exiting = true;
  try {
    if (action === "back" && (handleBack?.() || router?.pop())) return;
    if (guard && !(await guard())) return;
    postToHost({ type: "lile:exit", action });
  } catch {
    // A failed save must keep the current page alive.
    window.alert(getLanguage() === "zh-CN" ? "保存失败，请重试。" : "Save failed. Please retry.");
  } finally {
    exiting = false;
  }
}

export const lile = {
  navigateTo(pageId: string) { router?.push(pageId); },
  navigateBack() { void leave("back"); },
  close() { void leave("close"); },
  onBack(fn: () => boolean) {
    handleBack = fn;
    return () => { if (handleBack === fn) handleBack = undefined; };
  },
  onBeforeClose(fn: ExitGuard) {
    guard = fn;
    return () => { if (guard === fn) guard = undefined; };
  },
  request: (url: string) => invoke<string>("request", {url}),
  openExternal: (url: string) => invoke<void>("openExternal", {url}),
  storage: {
    get: <T>(key: string) => invoke<T | null>("storage.get", {key}),
    set: (key: string, value: unknown) => invoke<void>("storage.set", {key, value}),
  },
  ai: { generate: (prompt: string) => invoke<string>("ai.generate", {prompt}) },
  documents: { create: (input: ArticleDocument) => invoke<void>("documents.create", {input}) },
  clipboard: { writeText: (text: string) => invoke<void>("clipboard.writeText", {text}) },
};

export function mountApp(app: AppDefinition, options: MountOptions): () => void {
  const stack: string[] = [];
  const root = options.root;
  let activeId = options.initialPage ?? app.initialPage;
  if (!app.pages[activeId]) throw new Error(`Unknown page: ${activeId}`);
  document.documentElement.lang = getLanguage();
  const storage = scopedStorage(app.id);
  let mounted = true;

  const contextFor = (pageId: string): MiniAppContext => ({
    appId: app.id,
    pageId,
    root,
    storage,
    getLanguage,
    navigate,
  });

  const render = (pageId: string) => {
    if (!mounted) return;
    const page = app.pages[pageId];
    document.title = localizedTitle(page.title, getLanguage());
    const view = page.render(contextFor(pageId));
    if (root.childNodes.length === 1 && root.firstChild === view) return;
    root.replaceChildren();
    append(root, view);
  };

  function navigate(pageId: string, push = true): void {
    if (!app.pages[pageId]) throw new Error(`Unknown page: ${pageId}`);
    if (pageId === activeId) return;
    if (push) stack.push(activeId);
    const previous = app.pages[activeId];
    const previousContext = contextFor(activeId);
    previous.onHide?.(previousContext);
    previous.onUnload?.(previousContext);
    activeId = pageId;
    const next = app.pages[pageId];
    const nextContext = contextFor(pageId);
    next.onLoad?.(nextContext);
    next.onShow?.(nextContext);
    render(pageId);
  }

  const activeRouter = {
    push: navigate,
    pop() {
      const previous = stack.pop();
      if (!previous) return false;
      navigate(previous, false);
      return true;
    },
  };
  router = activeRouter;
  function receive(event: MessageEvent) {
    if (event.origin !== location.origin || event.source !== window.parent || window.parent === window) return;
    if (event.data?.type !== "lile:navigation") return;
    const action = event.data.action;
    if (action !== "back" && action !== "close") return;
    event.ports[0]?.postMessage("handled");
    void leave(action);
  }
  window.addEventListener("message", receive);
  postToHost({ type: "lile:ready" });
  const first = app.pages[activeId];
  const firstContext = contextFor(activeId);
  first.onLoad?.(firstContext);
  first.onShow?.(firstContext);
  render(activeId);
  const unsubscribe = onLanguageChange(() => render(activeId));

  return () => {
    if (!mounted) return;
    mounted = false;
    if (router === activeRouter) router = undefined;
    window.removeEventListener("message", receive);
    unsubscribe();
    const page = app.pages[activeId];
    const context = contextFor(activeId);
    page.onHide?.(context);
    page.onUnload?.(context);
    root.replaceChildren();
  };
}
