/** Package-byte provenance prerequisite only. Node handles do not establish
 * Windows no-reparse/ACL trust, native admission, or immunity to ABA changes. */
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

export const NATIVE_PROFILE_UNAVAILABLE =
  "AGENT_NATIVE_PROFILE_UNAVAILABLE: fixed bundled artifacts are unavailable.";
export const NATIVE_PROFILE_SOURCE = "d27764b82f7118f674371e6d6e76271d9d606edb";
export const NATIVE_PROFILE_DESIGN =
  "2f831f934a2d4672e213b3842e9ebfb7ffe695ee694e2bdcbc1211d9ba950f4f";
export const NATIVE_PROFILE_NODE_SHA256 =
  "ba4e6d110e8c1592a1ecd390f6b05f3da124b13871a5be62b341a07a853c6c32";
const MANIFEST = "cellar-native-manifest.json";
const MAX_MANIFEST = 16_384;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const artifact = <T extends string>(path: T, maximum: number) =>
  z
    .object({
      path: z.literal(path),
      bytes: z.number().int().positive().max(maximum),
      sha256: sha,
    })
    .strict();
const manifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    sourceRevision: z.literal(NATIVE_PROFILE_SOURCE),
    designSha256: z.literal(NATIVE_PROFILE_DESIGN),
    native: artifact("cellar-codex.exe", 512_000_000),
    node: artifact("node.exe", 256_000_000).extend({
      sha256: z.literal(NATIVE_PROFILE_NODE_SHA256),
    }),
    server: artifact("build/index.js", 16_000_000),
    mcp: artifact("build/mcp.js", 16_000_000),
    bootstrapDigest: sha,
  })
  .strict();
export type NativeProfileManifest = z.infer<typeof manifestSchema>;
type Entry = NativeProfileManifest["native" | "node" | "server" | "mcp"];
const hash = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/** Exact UTF-8 JSON key order, including each entry's path/bytes/sha256 order.
 * This pure packaging helper grants no capture or profile authority. */
export function nativeProfileBootstrapDigest(
  manifest: NativeProfileManifest,
): string {
  const entry = (value: Entry) => ({
    path: value.path,
    bytes: value.bytes,
    sha256: value.sha256,
  });
  return hash(
    JSON.stringify({
      schemaVersion: manifest.schemaVersion,
      sourceRevision: manifest.sourceRevision,
      designSha256: manifest.designSha256,
      node: entry(manifest.node),
      server: entry(manifest.server),
      mcp: entry(manifest.mcp),
    }),
  );
}

type ReadonlyDeep<T> = { readonly [K in keyof T]: ReadonlyDeep<T[K]> };
export interface NativeArtifactIdentity {
  /** Exact Node fstat integers; native matching needs a separately verified scheme. */
  readonly dev: string;
  readonly ino: string;
  readonly bytes: number;
  readonly sha256: string;
}
export interface NativeProfileArtifactView {
  readonly packageRoot: string;
  readonly manifest: ReadonlyDeep<NativeProfileManifest>;
  readonly files: Readonly<
    Record<
      "manifest" | "native" | "node" | "server" | "mcp",
      NativeArtifactIdentity
    >
  >;
}
declare const issued: unique symbol;
export interface NativeProfileArtifacts {
  readonly [issued]: true;
  readonly view: NativeProfileArtifactView;
}
interface Retained {
  file: FileHandle;
  path: string;
  stat: BigIntStats;
  identity: NativeArtifactIdentity;
}
interface State {
  root: string;
  assertCurrent: () => void;
  files: Retained[];
  closed: boolean;
  work?: Promise<void>;
  closing?: Promise<void>;
}
const captures = new WeakMap<NativeProfileArtifacts, State>();
// Failed unpublished captures have no issued token to own cleanup. Retain their
// closed states and serialize factories until every such handle is closed.
const unpublishedCleanup = new Set<State>();
let captureInProgress = false;
const unavailable = () => new Error(NATIVE_PROFILE_UNAVAILABLE);
class ContextRevoked {
  constructor(readonly error: unknown) {}
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function check(state: State): void {
  if (state.closed) throw unavailable();
  try {
    state.assertCurrent();
  } catch (error) {
    throw new ContextRevoked(error);
  }
  if (
    process.platform !== "win32" ||
    resolve(process.execPath) !== join(state.root, "node.exe") ||
    resolve(process.cwd()) !== state.root ||
    !process.argv[1] ||
    resolve(process.argv[1]) !== join(state.root, "build", "index.js")
  )
    throw unavailable();
}
async function checked<T>(state: State, action: () => Promise<T>): Promise<T> {
  check(state);
  const value = await action();
  check(state);
  return value;
}
function same(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.nlink === b.nlink &&
    a.mode === b.mode &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.birthtimeNs === b.birthtimeNs
  );
}
function validStat(stat: BigIntStats, maximum: number): void {
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1n ||
    stat.dev <= 0n ||
    stat.dev > 0xffff_ffffn ||
    stat.ino <= 0n ||
    stat.ino > 0xffff_ffff_ffff_ffffn ||
    stat.size <= 0n ||
    stat.size > BigInt(maximum)
  )
    throw unavailable();
}
async function readHash(
  state: State,
  file: FileHandle,
  length: number,
  keepBytes: boolean,
) {
  const digest = createHash("sha256");
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(65_536);
  let position = 0;
  for (;;) {
    const { bytesRead } = await checked(state, () =>
      file.read(
        buffer,
        0,
        Math.min(buffer.length, length + 1 - position),
        position,
      ),
    );
    if (!bytesRead) break;
    position += bytesRead;
    if (position > length) throw unavailable();
    digest.update(buffer.subarray(0, bytesRead));
    if (keepBytes) chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }
  if (position !== length) throw unavailable();
  return {
    sha256: digest.digest("hex"),
    bytes: keepBytes ? Buffer.concat(chunks) : undefined,
  };
}
async function retain(
  state: State,
  path: string,
  maximum: number,
  expected?: Entry,
) {
  const pathBefore = await checked(state, () => lstat(path, { bigint: true }));
  validStat(pathBefore, maximum);
  check(state);
  const file = await open(path, "r");
  // Register before the post-await callback so revocation cannot leak this handle.
  const retained: Retained = {
    file,
    path,
    stat: pathBefore,
    identity: { dev: "", ino: "", bytes: 0, sha256: "" },
  };
  state.files.push(retained);
  check(state);
  const before = await checked(state, () => file.stat({ bigint: true }));
  validStat(before, maximum);
  if (
    !same(pathBefore, before) ||
    (expected && before.size !== BigInt(expected.bytes))
  )
    throw unavailable();
  const read = await readHash(state, file, Number(before.size), !expected);
  const after = await checked(state, () => file.stat({ bigint: true }));
  const pathAfter = await checked(state, () => lstat(path, { bigint: true }));
  validStat(pathAfter, maximum);
  if (
    !same(before, after) ||
    !same(after, pathAfter) ||
    (expected && read.sha256 !== expected.sha256)
  )
    throw unavailable();
  retained.stat = after;
  retained.identity = freeze({
    dev: after.dev.toString(),
    ino: after.ino.toString(),
    bytes: Number(after.size),
    sha256: read.sha256,
  });
  return { retained, bytes: read.bytes };
}
async function closeFiles(state: State): Promise<void> {
  let failed = false;
  for (const value of state.files.splice(0)) {
    try {
      await value.file.close();
    } catch {
      failed = true;
      state.files.push(value);
    }
  }
  if (failed) throw unavailable();
}
function rethrow(error: unknown): never {
  throw error instanceof ContextRevoked ? error.error : unavailable();
}

/** No caller path/manifest/override, credentials, cloud or runtime fallback.
 * The callback is trusted host code, stored privately for every later recheck. */
export async function captureNativeProfileArtifacts(
  assertCurrent: () => void,
): Promise<NativeProfileArtifacts> {
  const state: State = {
    root: dirname(resolve(process.execPath)),
    assertCurrent,
    files: [],
    closed: false,
  };
  if (captureInProgress) throw unavailable();
  captureInProgress = true;
  try {
    check(state);
    // At most five retained handles per failed factory; one cleanup attempt per
    // handle per new capture call. No new files open until cleanup succeeds.
    for (const pending of unpublishedCleanup) {
      await closeFiles(pending);
      unpublishedCleanup.delete(pending);
      check(state);
    }
    const captured = await retain(
      state,
      join(state.root, MANIFEST),
      MAX_MANIFEST,
    );
    check(state);
    const manifest = manifestSchema.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(captured.bytes),
      ),
    );
    if (manifest.bootstrapDigest !== nativeProfileBootstrapDigest(manifest))
      throw unavailable();
    const files = { manifest: captured.retained.identity } as Record<
      keyof NativeProfileArtifactView["files"],
      NativeArtifactIdentity
    >;
    for (const key of ["native", "node", "server", "mcp"] as const) {
      const value = await retain(
        state,
        join(state.root, manifest[key].path),
        manifest[key].bytes,
        manifest[key],
      );
      check(state);
      files[key] = value.retained.identity;
    }
    check(state);
    const token = Object.freeze({
      view: freeze({ packageRoot: state.root, manifest, files }),
      toJSON() {
        throw unavailable();
      },
    }) as unknown as NativeProfileArtifacts;
    captures.set(token, state);
    return token;
  } catch (error) {
    state.closed = true;
    try {
      await closeFiles(state);
    } catch {
      unpublishedCleanup.add(state);
      throw unavailable();
    }
    rethrow(error);
  } finally {
    captureInProgress = false;
  }
}

/** Checks actual issuance and current host authority synchronously. This does
 * not reread file bytes or replace the explicit asynchronous hash recheck. */
export function assertNativeProfileArtifactsCurrent(
  token: NativeProfileArtifacts,
): void {
  const state = captures.get(token);
  if (!state || state.closed || state.work) throw unavailable();
  try {
    check(state);
  } catch (error) {
    state.closed = true;
    // Handles remain owned by this token until its explicit close finishes.
    rethrow(error);
  }
}

/** Rehashes original handles and checks current path identity too. Still a
 * point-in-time observation, not a Windows filesystem/admission guarantee. */
export async function recheckNativeProfileArtifacts(
  token: NativeProfileArtifacts,
): Promise<void> {
  const state = captures.get(token);
  if (!state || state.closed || state.work) throw unavailable();
  // Register the work before callbacks can reenter recheck/close.
  const work = Promise.resolve().then(async () => {
    try {
      for (const retained of state.files) {
        const before = await checked(state, () =>
          retained.file.stat({ bigint: true }),
        );
        if (!same(before, retained.stat)) throw unavailable();
        const read = await readHash(
          state,
          retained.file,
          retained.identity.bytes,
          false,
        );
        const after = await checked(state, () =>
          retained.file.stat({ bigint: true }),
        );
        const path = await checked(state, () =>
          lstat(retained.path, { bigint: true }),
        );
        validStat(path, retained.identity.bytes);
        if (
          !same(before, after) ||
          !same(after, path) ||
          read.sha256 !== retained.identity.sha256
        )
          throw unavailable();
      }
      check(state);
    } catch (error) {
      state.closed = true;
      await closeFiles(state);
      rethrow(error);
    }
  });
  state.work = work;
  try {
    await work;
  } finally {
    state.work = undefined;
  }
  try {
    check(state);
  } catch (error) {
    state.closed = true;
    await closeFiles(state);
    rethrow(error);
  }
}

/** Revokes synchronously; cleanup never requires current consent or credentials. */
export async function closeNativeProfileArtifacts(
  token: NativeProfileArtifacts,
): Promise<void> {
  const state = captures.get(token);
  if (!state) throw unavailable();
  if (state.closing) return state.closing;
  state.closed = true;
  state.closing = (async () => {
    if (state.work) {
      try {
        await state.work;
      } catch {
        /* Already failed closed. */
      }
    }
    await closeFiles(state);
  })();
  try {
    await state.closing;
  } catch (error) {
    // Keep failed handles owned and allow an explicit cleanup retry, while the
    // token remains permanently closed to all provenance consumers.
    state.closing = undefined;
    throw error;
  }
}
