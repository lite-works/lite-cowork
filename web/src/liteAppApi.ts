import { api as core } from "./api";
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      "X-LiteApp-Window": windowKey,
      ...(init.body instanceof FormData
        ? {}
        : { "Content-Type": "application/json" }),
      ...init.headers,
    },
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    let code: string | undefined;
    try {
      const body = await response.json();
      message = body.error || message;
      code = typeof body.code === "string" ? body.code : undefined;
    } catch {
      /* Keep HTTP message. */
    }
    throw Object.assign(new Error(message), {code, status:response.status});
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
export type MiniApp = {
  icon?: string;
  id: string;
  version: string;
  name: { en: string; zh?: string };
  description: { en: string; zh?: string };
  permissions?: string[];
  allowedHosts?: string[];
  mcp?: {tools?: {name:string}[]};
};

export type Launch = {session: string; url: string; app: MiniApp};
let windowKey = "";
export const api = {
  library: async () => {
    const result = await request<{window:string}>("/api/liteapp/library", {method:"POST"});
    windowKey = result.window;
  },
  installPending: (key:string) => request<MiniApp>("/api/liteapp/install",{method:"POST",headers:{"X-LiteApp-Pending":key,"X-LiteApp-Window":windowKey}}),
  claim: async (ticket: string) => {
    const launch = await request<{appId?: string;preview?: MiniApp;pending?: string;standalone?:boolean;window:string;devWindowId?:string;devWorkspace?:string}>("/api/liteapp/claim", {method:"POST", headers:{"X-LiteApp-Launch":ticket}});
    windowKey = launch.window;
    return launch;
  },
  launch: (id: string, embedded=true) => request<Launch>("/api/liteapp/open", {method:"POST",headers:{"X-LiteApp-Window":windowKey},body:JSON.stringify({id,embedded})}),
  session: (key: string, op: "check" | "close") => request<void>("/api/liteapp/"+op, {method:"POST",keepalive:true,headers:{"X-LiteApp-Session":key}}),
  invoke: (session: string, id: string, method: string, args: object, signal?: AbortSignal) =>
    request<{value: unknown}>(`/api/app-bridge/${encodeURIComponent(id)}`, {
      method: "POST", signal, headers: {"X-LiteApp-Session":session}, body: JSON.stringify({ ...args, method }),
    }),
  miniApps: () => request<{ apps: MiniApp[] }>("/api/miniapps"),
  inspectMiniApp: (file: File) => request<MiniApp>("/api/miniapps/inspect", {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
  }),
  installMiniApp: (file: File) => request<MiniApp>("/api/miniapps", {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
  }),
  removeMiniApp: (id: string) => request<void>(`/api/miniapps/${encodeURIComponent(id)}`, { method: "DELETE" }),
  openBrowser: core.openBrowser,
  openManager: (appId:string, standalone=false) => request<void>("/api/apps/manager", {method:"POST",body:JSON.stringify({appId,standalone})}),
  mcpAuthorization: (id:string) => request<{authorizations:{caller:string;access:string}[]}>(`/api/miniapps/${encodeURIComponent(id)}/mcp-authorization`),
  setMcpAuthorization: (id:string, authorized:boolean, access="read", caller="") => request<{authorized:boolean;callerToken?:string}>(`/api/miniapps/${encodeURIComponent(id)}/mcp-authorization`, {method:"POST",body:JSON.stringify({authorized,access,caller})}),
  mcpCommand: (id:string) => request<{command:string}>(`/api/miniapps/${encodeURIComponent(id)}/mcp-command`),
  devWindowEvent: (workspace:string, windowId:string) => request<{command?:{id:string;action:string;appId?:string;standalone?:boolean}}>(`/api/dev-mcp/liteapps/window-event?workspace=${encodeURIComponent(workspace)}&windowId=${encodeURIComponent(windowId)}`),
  devWindowResult: (workspace:string, windowId:string, result:{id:string;state?:Record<string,unknown>;png?:string;error?:string}) => request<{ok:boolean}>(`/api/dev-mcp/liteapps/window-result?workspace=${encodeURIComponent(workspace)}`,{method:"POST",body:JSON.stringify({windowId,...result})}),
};
