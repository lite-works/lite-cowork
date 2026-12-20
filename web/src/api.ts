import type {ReportEdit} from "./reportEdits";
import type { AppState, Task, Workspace, Skill } from "./types";

export class ApiError extends Error {
  readonly code?: string;
  readonly upstreamStatus?: number;

  constructor(message: string, code?: string, upstreamStatus?: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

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
    let code: string | undefined;
    let upstreamStatus: number | undefined;
    try {
      const body = await response.json() as {
        error?: unknown;
        code?: unknown;
        upstreamStatus?: unknown;
      };
      if (typeof body.error === "string") message = body.error;
      if (typeof body.code === "string") code = body.code;
      if (typeof body.upstreamStatus === "number" && Number.isInteger(body.upstreamStatus)) {
        upstreamStatus = body.upstreamStatus;
      }
    } catch {
      /* Keep HTTP message. */
    }
    throw new ApiError(message, code, upstreamStatus);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
export const api = {
  planReportEdits: (prompt:string, context:string, signal:AbortSignal) =>
    request<{edits:ReportEdit[]}>("/api/reports/edit", {method:"POST", body:JSON.stringify({prompt,context}),signal}),
  askReport: (prompt:string, context:string, signal:AbortSignal) =>
    request<{answer:string}>("/api/reports/ask", {method:"POST", body:JSON.stringify({prompt,context}),signal}),
  installedApps: () => request<{apps: {icon?: string; id: string; name: {en: string; zh?: string}; version: string}[]}>("/api/apps/catalog"),
  openApps: (appId?: string) => request<{ ok: boolean }>("/api/apps/open", {
    method: "POST", body: appId ? JSON.stringify({ appId }) : undefined,
  }),
  state: (diagnostics = false) => request<AppState>(diagnostics ? "/api/state?diagnostics=1" : "/api/state"),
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
    requireSandbox?: boolean;
    workspace: string;
    engine: "claude" | "codex";
    prompt: string;
    skill?: string;
    parent?: string;
    repeatOf?: string;
  }, attachment?: File[]) => {
    if (!attachment?.length) {
      return request<Task>("/api/tasks", {
        method: "POST",
        body: JSON.stringify(input),
      });
    }
    const body = new FormData();
    body.append("input", JSON.stringify(input));
    for (const file of attachment) body.append("attachment", file, file.name);
    return request<Task>("/api/tasks", { method: "POST", body });
  },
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
    request<Workspace | { cancelled: true }>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  restoreDefaultWorkspace: () =>
    request<Workspace>("/api/workspaces/restore-default", { method: "POST" }),
  settings: (patch: {
    provider?: string;
    baseUrl?: string;
    protocol?: string;
    model?: string;
    auth?: string;
    remember?: boolean;
    noAuth?: boolean;
    key?: string;
  }) =>
    request<void>("/api/settings", {
      method: "POST",
      body: JSON.stringify(patch),
    }),
  clearKey: () => request<void>("/api/settings", { method: "DELETE" }),
  check: () =>
    request<{ ok: boolean }>("/api/check", { method: "POST", body: "{}" }),
  verifyOpenRouterKey: () =>
    request<{ ok: boolean }>("/api/check?mode=key", {
      method: "POST",
      body: "{}",
    }),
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
  importSkill: (path = "") =>
    request<{ name: string } | { cancelled: true }>("/api/skills", {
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
