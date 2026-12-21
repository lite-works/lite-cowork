/**
 * Client helper for the local report service.
 *
 * The service is local: it reads registered folders on this machine and
 * writes finished outputs back into the reserved `Lite Reports` subfolder of
 * that folder. Nothing here talks to a cloud model, and nothing is sent
 * anywhere else.
 */
export type ReportScanFile = {
  /** Path relative to the scanned folder, always with forward slashes. */
  path: string;
  /** Raw file bytes as standard base64. */
  data?: string;
  /** Present when the file could not be read. */
  issue?: string;
};

export type ReportScanResult = {
  /** Opaque snapshot id used when saving an output. */
  snapshot: string;
  files: ReportScanFile[];
};

export type ReportSaveResult = {
  /** Absolute path of the written file. */
  path: string;
  /** Actual basename of the written file. */
  name: string;
};

export type ReportUndoResult = { ok: true };

async function request<T>(
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed.error === "string" && parsed.error.trim()) {
        message = parsed.error;
      }
    } catch {
      /* Keep the HTTP message. */
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export const reportApi = {
  /** Read the registered folder and return the files it detected. */
  scan: (workspace: string, signal?: AbortSignal) =>
    request<ReportScanResult>("/api/reports/scan", { workspace }, signal),
  /** Write a finished output into the reserved report subfolder. */
  save: (
    input: { workspace: string; snapshot: string; name: string; data: string },
    signal?: AbortSignal,
  ) =>
    request<ReportSaveResult>(
      "/api/reports/save",
      {
        workspace: input.workspace,
        snapshot: input.snapshot,
        name: input.name,
        data: input.data,
      },
      signal,
    ),
  /** Remove a file this session wrote. */
  undo: (input: { workspace: string; path: string }) =>
    request<ReportUndoResult>(
      "/api/reports/undo",
      { workspace: input.workspace, path: input.path },
    ),
};

/** Encode bytes as standard base64 for the save request. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}
