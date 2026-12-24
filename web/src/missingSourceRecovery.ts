export type MissingSourceRecoveryCandidate = {
  status: string;
  error?: string;
  intent?: string;
  chatOnly?: boolean;
};

const missingWorkspaceFileError = "找不到指定的工作区文件，请检查文件名后重试。";

export function canEditOriginalRequest(
  task: MissingSourceRecoveryCandidate | undefined,
  busy: boolean,
): boolean {
  return Boolean(
    !busy &&
    task &&
    task.status === "error" &&
    task.intent !== "ask" &&
    !task.chatOnly &&
    task.error === missingWorkspaceFileError,
  );
}
