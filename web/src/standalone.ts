export type NativeDocument = {
  documentId: string;
  name: string;
  path?: string;
  content: string;
  mimeType: string;
};

export type RecentDocument = {
  id: string;
  name: string;
  path?: string;
  modifiedAt?: string;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try { message = (await response.json()).error || message; } catch { /* Keep HTTP message. */ }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export const standalone = {
  open: () => request<NativeDocument | { cancelled: true }>("/api/documents/open", { method: "POST", body: "{}" }),
  reopen: (id: string) => request<NativeDocument>(`/api/documents/recent/${encodeURIComponent(id)}/open`, { method: "POST", body: "{}" }),
  recent: () => request<{ documents: RecentDocument[] }>("/api/documents/recent"),
  saveAs: (input: { documentId?: string; name: string; content: string }) =>
    request<{ documentId: string; name: string } | { cancelled: true }>("/api/documents/save-as", { method: "POST", body: JSON.stringify(input) }),
  encodeText: (text: string) => {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return btoa(binary);
  },
};
