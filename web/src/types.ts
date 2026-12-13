export type Workspace = { id: string; name: string };
export type Skill = { name: string; description: string; enabled: boolean };
export type Change = { path: string; kind: "added" | "modified" | "deleted" };
export type Task = {
  id: string;
  workspace: string;
  prompt: string;
  engine: "claude" | "codex";
  skill?: string;
  parent?: string;
  status: "queued" | "running" | "done" | "error" | "cancelled" | "applied";
  created: string;
  error?: string;
  changes: Change[];
};
export type AppState = {
  local: boolean;
  ready: boolean;
  docker: boolean;
  ori?: { claude: string; codex: string };
  models: { claude: string; codex: string };
  workspaces: Workspace[];
  skills: Skill[];
  tasks: Task[];
};
export type EventItem = {
  seq: number;
  type: "status" | "text" | "tool" | "error";
  text: string;
};
