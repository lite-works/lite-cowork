import type { AppState, Task, Workspace, Skill } from "./types";

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init.body instanceof FormData
        ? {}
        : { "Content-Type": "application/json" }),
      ...init.headers,
    },
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      message = body.error || message;
    } catch {
      /* Keep HTTP message. */
    }
    throw new Error(message);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
export type MiniApp = {
  id: string;
  version: string;
  name: { en: string; zh?: string };
  description: { en: string; zh?: string };
  permissions?: string[];
  allowedHosts?: string[];
};

export const api = {
  invoke: (id: string, method: string, args: object) =>
    request<{value: unknown}>(`/api/app-bridge/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify({ ...args, method }),
    }),
  miniApps: () => request<{ apps: MiniApp[] }>("/api/miniapps"),
  installMiniApp: (file: File) => request<MiniApp>("/api/miniapps", {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
  }),
  removeMiniApp: (id: string) => request<void>(`/api/miniapps/${encodeURIComponent(id)}`, { method: "DELETE" }),
  state: () => request<AppState>("/api/state"),
  access: () => request<{ mode: "ask" | "auto" | "full" }>("/api/access"),
  setAccess: (mode: "ask" | "auto" | "full") =>
    request<{ mode: "ask" | "auto" | "full" }>("/api/access", {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),
  authLocal: (token: string) =>
    request<void>("/api/auth/local", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  createTask: (input: {
    workspace: string;
    engine: "claude" | "codex";
    prompt: string;
    skill?: string;
    parent?: string;
  }) =>
    request<Task>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createSalesReport: (input: { id: string; workspace: string; path: string; previousTaskId?: string }) =>
    request<Task>("/api/reports/sales", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  cancel: (id: string) =>
    request<Task>(`/api/tasks/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      body: "{}",
    }),
  apply: (id: string) =>
    request<Task>(`/api/tasks/${encodeURIComponent(id)}/apply`, {
      method: "POST",
      body: "{}",
    }),
  reject: (id: string) =>
    request<Task>(`/api/tasks/${encodeURIComponent(id)}/reject`, {
      method: "POST",
      body: "{}",
    }),
  files: (workspace: string, task?: string) =>
    request<{ files: string[] }>(
      `/api/files?workspace=${encodeURIComponent(workspace)}${task ? `&task=${encodeURIComponent(task)}` : ""}`,
    ),
  file: async (
    workspace: string,
    path: string,
    task?: string,
    base = false,
  ) => {
    const response = await fetch(
      `/api/file?workspace=${encodeURIComponent(workspace)}&path=${encodeURIComponent(path)}${task ? `&task=${encodeURIComponent(task)}` : ""}${base ? "&base=1" : ""}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        message = (await response.json()).error || message;
      } catch {
        /* Keep HTTP message. */
      }
      throw new Error(message);
    }
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      mime: response.headers.get("Content-Type") || "",
    };
  },
  addWorkspace: (path = "") =>
    request<Workspace>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  settings: (patch: {
    key?: string;
    recovery?: Record<string, unknown>;
    password?: string;
  }) =>
    request<void>("/api/settings", {
      method: "POST",
      body: JSON.stringify(patch),
    }),
  check: () =>
    request<{ ok: boolean }>("/api/check", { method: "POST", body: "{}" }),
  openBrowser: (url: string) =>
    request<{ ok: boolean }>("/api/browser", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),
  toggleSkill: (name: string, enabled: boolean) =>
    request<Skill>("/api/skills", {
      method: "POST",
      body: JSON.stringify({ name, enabled }),
    }),
  importSkill: (path: string) =>
    request<Skill>("/api/skills", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  upload: (workspace: string, file: File) => {
    const body = new FormData();
    body.append("file", file);
    return request<{ path: string }>(
      `/api/upload?workspace=${encodeURIComponent(workspace)}`,
      { method: "POST", body },
    );
  },
};
