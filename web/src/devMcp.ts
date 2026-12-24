export type DevMcpOperation = {
  id: string;
  action: "start_edit" | "edit_cell" | "save_copy" | "discard" | "resolve_discard";
  path?: string;
  address?: string;
  value?: string;
  name?: string;
  choice?: "confirm" | "cancel";
  signal?: AbortSignal;
};

export type DevMcpOperationResult = { id: string; ok: boolean; error?: string; path?: string; dialog?: string | null };

export function respondDevMcpOperation(result: DevMcpOperationResult) {
  window.dispatchEvent(new CustomEvent<DevMcpOperationResult>("lile-dev-mcp-result", { detail: result }));
}
