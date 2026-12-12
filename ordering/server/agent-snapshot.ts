import { createHash, randomUUID } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { Dataset, Settings, Store } from "../src/domain.js";

export const MAX_AGENT_SNAPSHOT_BYTES = 160_000_000;
export const SNAPSHOT_INVALID =
  "SNAPSHOT_INVALID: calculation snapshot verification failed.";
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const time = Date.parse(`${value}T00:00:00.000Z`);
    return (
      Number.isFinite(time) &&
      new Date(time).toISOString().slice(0, 10) === value
    );
  });
const envelope = z
  .object({
    schemaVersion: z.literal(1),
    requestBinding: z.string().uuid(),
    // Records have already passed the import boundary. This verifies the outer
    // launch envelope, not a new validation/attestation of every imported record.
    dataset: z.custom<Dataset>(
      (value) =>
        typeof value === "object" && value !== null && !Array.isArray(value),
    ),
    store: z.string().min(1).max(256),
    settings: z
      .object({
        coverage: z.number().finite(),
        lead: z.number().finite(),
        safety: z.number().finite(),
        recentWeight: z.number().finite(),
        uplift: z.number().finite(),
        maxAge: z.number().finite(),
      })
      .strict(),
    list: z.enum(["regular", "lto"]),
    today: day,
  })
  .strict();
export const snapshotIdentitySchema = z
  .object({
    schemaVersion: z.literal(1),
    requestBinding: z.string().uuid(),
    byteLength: z.number().int().positive().max(MAX_AGENT_SNAPSHOT_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type SnapshotIdentity = z.infer<typeof snapshotIdentitySchema>;
type SnapshotInput = {
  dataset: Dataset;
  store: Store;
  settings: Settings;
  list: "regular" | "lto";
  today: string;
};
const issuedSnapshots = new WeakMap<object, Buffer>();

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Captures one private byte buffer. No credentials or caller-provided identity
 * enter this descriptor; it is byte provenance, not a profile-admission token. */
export function prepareAgentSnapshot(input: SnapshotInput) {
  const bytes = Buffer.from(
    JSON.stringify({
      ...input,
      schemaVersion: 1,
      requestBinding: randomUUID(),
    }),
  );
  if (!bytes.length || bytes.length > MAX_AGENT_SNAPSHOT_BYTES)
    throw new Error(SNAPSHOT_INVALID);
  const snapshot = freeze(envelope.parse(JSON.parse(bytes.toString("utf8"))));
  const identity = freeze(
    snapshotIdentitySchema.parse({
      schemaVersion: 1,
      requestBinding: snapshot.requestBinding,
      byteLength: bytes.length,
      sha256: digest(bytes),
    }),
  );
  const prepared = Object.freeze({
    snapshot,
    identity,
    write: (path: string) => writeFile(path, bytes, { flag: "wx" }),
    arguments: (path: string) => [
      path,
      "--cellar-snapshot-v1",
      identity.requestBinding,
      String(identity.byteLength),
      identity.sha256,
    ],
  });
  issuedSnapshots.set(prepared, bytes);
  return prepared;
}
export type PreparedAgentSnapshot = ReturnType<typeof prepareAgentSnapshot>;

/** Checks actual local issuance; copying public identity fields grants no ownership. */
export function assertPreparedAgentSnapshot(
  prepared: PreparedAgentSnapshot,
): void {
  if (!issuedSnapshots.has(prepared)) throw new Error(SNAPSHOT_INVALID);
}

/** Compares bounded read chunks to the private canonical buffer without exposing it. */
export function verifyPreparedAgentSnapshotChunk(
  prepared: PreparedAgentSnapshot,
  offset: number,
  chunk: Uint8Array,
): void {
  const bytes = issuedSnapshots.get(prepared);
  if (
    !bytes ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset + chunk.byteLength > bytes.length ||
    !bytes.subarray(offset, offset + chunk.byteLength).equals(chunk)
  )
    throw new Error(SNAPSHOT_INVALID);
}

/** Reads at most expected length + 1, hashes and parses the same captured bytes.
 * Node's open is not a Windows no-reparse/ownership proof; native file trust and
 * the independently trusted launcher manifest are still required separately. */
export async function loadAgentSnapshot(args: readonly string[]) {
  try {
    if (
      args.length !== 5 ||
      args[1] !== "--cellar-snapshot-v1" ||
      !/^[1-9][0-9]{0,8}$/.test(args[3])
    )
      throw new Error(SNAPSHOT_INVALID);
    const expected = snapshotIdentitySchema.parse({
      schemaVersion: 1,
      requestBinding: args[2],
      byteLength: Number(args[3]),
      sha256: args[4],
    });
    const file = await open(args[0], "r");
    let bytes: Buffer;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== expected.byteLength)
        throw new Error(SNAPSHOT_INVALID);
      const buffer = Buffer.alloc(expected.byteLength + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = await file.read(
          buffer,
          length,
          buffer.length - length,
          length,
        );
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length !== expected.byteLength) throw new Error(SNAPSHOT_INVALID);
      bytes = buffer.subarray(0, length);
    } finally {
      await file.close();
    }
    const actualDigest = digest(bytes);
    if (actualDigest !== expected.sha256) throw new Error(SNAPSHOT_INVALID);
    const snapshot = freeze(envelope.parse(JSON.parse(bytes.toString("utf8"))));
    if (snapshot.requestBinding !== expected.requestBinding)
      throw new Error(SNAPSHOT_INVALID);
    return Object.freeze({
      snapshot,
      identity: freeze({ ...expected, sha256: actualDigest }),
    });
  } catch {
    throw new Error(SNAPSHOT_INVALID);
  }
}
