/** Small dependency-free DOM SDK for trusted, same-origin Lile mini-apps. */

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
  return typeof title === "string" ? title : title[current] ?? title.en ?? title["zh-CN"] ?? "Lile mini-app";
}

/** Mount a page lifecycle host. Calling the returned function unmounts the active page. */
export function mountApp(app: AppDefinition, options: MountOptions): () => void {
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

  function navigate(pageId: string): void {
    if (!app.pages[pageId]) throw new Error(`Unknown page: ${pageId}`);
    if (pageId === activeId) return;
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

  const first = app.pages[activeId];
  const firstContext = contextFor(activeId);
  first.onLoad?.(firstContext);
  first.onShow?.(firstContext);
  render(activeId);
  const unsubscribe = onLanguageChange(() => render(activeId));

  return () => {
    if (!mounted) return;
    mounted = false;
    unsubscribe();
    const page = app.pages[activeId];
    const context = contextFor(activeId);
    page.onHide?.(context);
    page.onUnload?.(context);
    root.replaceChildren();
  };
}
