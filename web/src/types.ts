import type { ProviderConfig } from "./provider";

export type Workspace = { id: string; name: string; path?: string };
export type Skill = { name: string; description: string; enabled: boolean };
export type Change = { path: string; kind: "added" | "modified" | "deleted" };
export type BillingRecord = {
  call?: number;
  generationId?: string;
  costUsd?: string;
  promptTokens?: number;
  completionTokens?: number;
};
export type Task = {
  intent?: "ask" | "work";
  chatOnly?: boolean;
  id: string;
  workspace: string;
  prompt: string;
  engine: "claude" | "codex" | "local";
  skill?: string;
  parent?: string;
  status: "queued" | "running" | "done" | "error" | "cancelled" | "applied" | "rejected";
  created: string;
  error?: string;
  changes: Change[];
  repeatOf?: string;
  billing?: BillingRecord[];
};
export type AppState = {
  local: boolean;
  debugMCP?: boolean;
  debugMCPWorkspace?: string;
  loopbackAITest?: boolean;
  appsAvailable?: boolean;
  ready: boolean;
  docker: boolean;
  ori?: { claude: string; codex: string };
  models: { claude: string; codex: string };
  workspaces: Workspace[];
  skills: Skill[];
  tasks: Task[];
  // Saved service settings. The credential is never part of the state.
  settings?: {
    config?: Partial<ProviderConfig>;
    ready?: boolean;
    legacyKey?: boolean;
  } & Partial<ProviderConfig>;
  legacyKey?: boolean;
};
export type EventItem = {
  seq: number;
  type: "status" | "text" | "tool" | "info" | "error" | "billing";
  text: string;
};
