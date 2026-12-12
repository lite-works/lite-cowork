import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  MAX_OTHER_REPORT_BYTES,
  MAX_HISTORY_XLSX_BYTES,
  MAX_REPORT_BUNDLE_BYTES,
  MAX_TEXT_REPORT_BYTES,
  type ReportKind,
} from "../src/domain.js";

export interface UploadSessionFileInput {
  name: string;
  size: number;
  kind?: ReportKind;
}

export interface UploadSessionFile extends UploadSessionFileInput {
  path: string;
  uploaded: boolean;
  nextChunk: number;
  receivedBytes: number;
}

export interface UploadSession {
  id: string;
  directory: string;
  files: UploadSessionFile[];
  expiresAt: number;
}

const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 20;
const MAX_STAGED_BYTES = 320_000_000;

export class ImportUploadSessions {
  private readonly sessions = new Map<string, UploadSession>();

  private constructor(private readonly root: string) {}

  static async open(root: string): Promise<ImportUploadSessions> {
    // Interrupted uploads contain raw customer files. This private directory is
    // fully owned by the app and is cleared whenever the local server starts.
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    const sessions = new ImportUploadSessions(root);
    const timer = setInterval(() => void sessions.cleanupExpired(), 60_000);
    timer.unref();
    return sessions;
  }

  async create(files: UploadSessionFileInput[]): Promise<UploadSession> {
    await this.cleanupExpired();
    if (!files.length || files.length > 20)
      throw new Error("Choose between one and twenty reports.");
    if (this.sessions.size >= MAX_SESSIONS)
      throw new Error("Another upload review is already open. Close it and try again.");
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_REPORT_BUNDLE_BYTES)
      throw new Error(`The report bundle exceeds the ${Math.round(MAX_REPORT_BUNDLE_BYTES / 1_000_000)} MB total limit.`);
    const activeBytes = [...this.sessions.values()].reduce(
      (sum, session) => sum + session.files.reduce((fileSum, file) => fileSum + file.size, 0),
      0,
    );
    if (activeBytes + totalBytes > MAX_STAGED_BYTES)
      throw new Error("Temporary upload storage is full. Close an older report review and try again.");
    for (const file of files) {
      if (!file.name.trim() || file.name.length > 120)
        throw new Error("File name must be between 1 and 120 characters.");
      if (!Number.isSafeInteger(file.size) || file.size < 0)
        throw new Error("Invalid report file size.");
      const maxBytes = /\.(csv|tsv)$/i.test(file.name)
        ? MAX_TEXT_REPORT_BYTES
        : /\.xlsx$/i.test(file.name) ? MAX_HISTORY_XLSX_BYTES
        : MAX_OTHER_REPORT_BYTES;
      if (file.size > maxBytes)
        throw new Error(/\.(csv|tsv)$/i.test(file.name)
          ? "CSV/TSV files may be up to 150 MB."
          : /\.xlsx$/i.test(file.name)
            ? "XLSX files may be up to 150 MB; files over 5 MB must contain a single dated sales history worksheet."
            : "Other report files are limited to 5 MB.");
    }
    const id = randomBytes(24).toString("hex");
    const directory = resolve(this.root, id);
    await mkdir(directory, { recursive: false });
    const session: UploadSession = {
      id,
      directory,
      files: files.map((file, index) => ({
        ...file,
        path: resolve(directory, `file-${index}.upload`),
        uploaded: false,
        nextChunk: 0,
        receivedBytes: 0,
      })),
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    this.sessions.set(id, session);
    return session;
  }

  get(id: string): UploadSession | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    if (session.expiresAt <= Date.now()) {
      void this.remove(id);
      return undefined;
    }
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    return session;
  }

  async remove(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    await rm(session.directory, { recursive: true, force: true });
  }

  async cleanupExpired(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()]
        .filter((session) => session.expiresAt <= Date.now())
        .map((session) => this.remove(session.id)),
    );
  }
}
