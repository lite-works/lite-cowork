/** Unconsumed host-byte prerequisite. Neither a context file nor this token
 * establishes native origin, Windows namespace trust or complete policy. */
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  assertPreparedAgentSnapshot,
  verifyPreparedAgentSnapshotChunk,
  type PreparedAgentSnapshot,
} from "./agent-snapshot.js";
import { assertProviderLease, type ProviderLease } from "./provider.js";
import {
  assertNativeProfileArtifactsCurrent,
  closeNativeProfileArtifacts,
  recheckNativeProfileArtifacts,
  NATIVE_PROFILE_SOURCE,
  NATIVE_PROFILE_DESIGN,
  type NativeProfileArtifacts,
} from "./native-profile-artifacts.js";

export const NATIVE_LAUNCH_UNAVAILABLE =
  "AGENT_NATIVE_PROFILE_UNAVAILABLE: native launch context is unavailable.";
export const MAX_NATIVE_LAUNCH_BYTES = 65_536;
const pathSchema = z
  .string()
  .min(4)
  .max(4096)
  .regex(/^[A-Za-z]:\\[^\0]*$/);
const decimal = (maximum: bigint) =>
  z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .max(20)
    .refine((value) => BigInt(value) <= maximum);
const fileSchema = z
  .object({
    path: pathSchema,
    dev: decimal(0xffff_ffffn),
    ino: decimal(0xffff_ffff_ffff_ffffn),
    bytes: z.number().int().positive().max(512_000_000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const wireSchema = z
  .object({
    schemaVersion: z.literal(1),
    sourceRevision: z.literal(NATIVE_PROFILE_SOURCE),
    designSha256: z.literal(NATIVE_PROFILE_DESIGN),
    bootstrapDigest: z.string().regex(/^[a-f0-9]{64}$/),
    requestBinding: z.string().uuid(),
    hostConnectionId: z.string().uuid(),
    provider: z.literal("badlands"),
    model: z.string().min(1).max(160),
    datasetId: z.string().min(1).max(256),
    store: z.string().min(1).max(256),
    list: z.enum(["regular", "lto"]),
    snapshot: fileSchema.extend({
      bytes: z.number().int().positive().max(160_000_000),
    }),
    artifacts: z
      .object({
        packageRoot: pathSchema,
        manifest: fileSchema,
        native: fileSchema,
        node: fileSchema,
        server: fileSchema,
        mcp: fileSchema,
      })
      .strict(),
  })
  .strict();
export type NativeLaunchWire = z.infer<typeof wireSchema>;
type FileIdentity = z.infer<typeof fileSchema>;
type DeepReadonly<T> = { readonly [K in keyof T]: DeepReadonly<T[K]> };
declare const issued: unique symbol;
export interface NativeLaunchContext {
  readonly [issued]: true;
  readonly view: {
    readonly dataRoot: string;
    readonly requestDirectory: string;
    readonly wire: DeepReadonly<NativeLaunchWire>;
    readonly descriptor: Readonly<FileIdentity>;
  };
}
interface Inputs {
  lease: ProviderLease;
  artifacts: NativeProfileArtifacts;
  prepared: PreparedAgentSnapshot;
  assertCurrent: () => void;
  signal: AbortSignal;
}
interface Retained {
  file: FileHandle;
  stat: BigIntStats;
  identity: FileIdentity;
  verify: (offset: number, chunk: Uint8Array) => void;
}
interface State extends Inputs {
  closed: boolean;
  claimed: boolean;
  ownsArtifacts: boolean;
  handles: Set<FileHandle>;
  retained: Retained[];
  work?: Promise<void>;
  closing?: Promise<void>;
}
const owners = new WeakMap<NativeLaunchContext, State>();
const claimedArtifacts = new WeakSet<NativeProfileArtifacts>();
const claimedSnapshots = new WeakSet<PreparedAgentSnapshot>();
const unpublishedCleanup = new Set<State>();
let preparing = false;
class GateError {
  constructor(readonly error: unknown) {}
}
const unavailable = () => new Error(NATIVE_LAUNCH_UNAVAILABLE);
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function check(state: State) {
  if (state.closed) throw unavailable();
  try {
    assertProviderLease(state.lease);
    assertNativeProfileArtifactsCurrent(state.artifacts);
    assertPreparedAgentSnapshot(state.prepared);
    state.assertCurrent();
    if (state.signal.aborted)
      throw new Error("AGENT_CANCELLED: native launch context was revoked.");
  } catch (error) {
    throw new GateError(error);
  }
}
function rethrow(error: unknown): never {
  throw error instanceof GateError ? error.error : unavailable();
}
async function checked<T>(state: State, operation: () => Promise<T>) {
  check(state);
  const value = await operation();
  check(state);
  return value;
}
function same(a: BigIntStats, b: BigIntStats) {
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
function valid(stat: BigIntStats, length: number) {
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1n ||
    stat.dev <= 0n ||
    stat.dev > 0xffff_ffffn ||
    stat.ino <= 0n ||
    stat.ino > 0xffff_ffff_ffff_ffffn ||
    stat.size !== BigInt(length)
  )
    throw unavailable();
}
async function digestRetained(state: State, retained: Retained) {
  const before = await checked(state, () =>
    retained.file.stat({ bigint: true }),
  );
  valid(before, retained.identity.bytes);
  if (!same(before, retained.stat)) throw unavailable();
  const hash = createHash("sha256"),
    buffer = Buffer.alloc(65_536);
  let position = 0;
  for (;;) {
    const { bytesRead } = await checked(state, () =>
      retained.file.read(
        buffer,
        0,
        Math.min(buffer.length, retained.identity.bytes + 1 - position),
        position,
      ),
    );
    if (!bytesRead) break;
    if (position + bytesRead > retained.identity.bytes) throw unavailable();
    const chunk = buffer.subarray(0, bytesRead);
    retained.verify(position, chunk);
    hash.update(chunk);
    position += bytesRead;
  }
  if (
    position !== retained.identity.bytes ||
    hash.digest("hex") !== retained.identity.sha256
  )
    throw unavailable();
  const after = await checked(state, () =>
    retained.file.stat({ bigint: true }),
  );
  const path = await checked(state, () =>
    lstat(retained.identity.path, { bigint: true }),
  );
  valid(path, retained.identity.bytes);
  if (!same(before, after) || !same(after, path)) throw unavailable();
}
async function retain(
  state: State,
  path: string,
  length: number,
  sha256: string,
  verify: Retained["verify"],
) {
  const pathBefore = await checked(state, () => lstat(path, { bigint: true }));
  valid(pathBefore, length);
  check(state);
  const file = await open(path, "r");
  state.handles.add(file);
  check(state);
  const stat = await checked(state, () => file.stat({ bigint: true }));
  if (!same(pathBefore, stat)) throw unavailable();
  const identity = fileSchema.parse({
    path,
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    bytes: length,
    sha256,
  });
  const retained = { file, stat, identity, verify };
  state.retained.push(retained);
  await digestRetained(state, retained);
  check(state);
  return identity;
}
async function cleanup(state: State) {
  let failed = false;
  for (const file of [...state.handles]) {
    try {
      await file.close();
      state.handles.delete(file);
    } catch {
      failed = true;
    }
  }
  if (state.ownsArtifacts) {
    try {
      await closeNativeProfileArtifacts(state.artifacts);
      state.ownsArtifacts = false;
    } catch {
      failed = true;
    }
  }
  if (failed) throw unavailable();
}

/** Transfers genuine artifact/snapshot ownership after validation and claim;
 * a failed preparation consumes them too. No caller path or manifest is accepted. */
export async function prepareNativeLaunchContext(
  inputs: Inputs,
): Promise<NativeLaunchContext> {
  if (preparing) throw unavailable();
  const state: State = {
    ...inputs,
    closed: false,
    claimed: false,
    ownsArtifacts: false,
    handles: new Set(),
    retained: [],
  };
  preparing = true;
  try {
    check(state);
    for (const pending of unpublishedCleanup) {
      await cleanup(pending);
      unpublishedCleanup.delete(pending);
      check(state);
    }
    if (
      claimedArtifacts.has(inputs.artifacts) ||
      claimedSnapshots.has(inputs.prepared)
    )
      throw unavailable();
    await checked(state, () => recheckNativeProfileArtifacts(inputs.artifacts));
    claimedArtifacts.add(inputs.artifacts);
    claimedSnapshots.add(inputs.prepared);
    state.claimed = true;
    state.ownsArtifacts = true;
    const dataRoot = pathSchema.parse(
      resolve(process.env.CELLAR_DATA_DIR ?? ".data"),
    );
    const base = join(dataRoot, ".cellar-native"),
      requestDirectory = join(base, randomUUID());
    await checked(state, () => mkdir(base, { recursive: true }));
    await checked(state, () => mkdir(requestDirectory, { recursive: false }));
    const snapshotPath = join(requestDirectory, "snapshot.json");
    await checked(state, () => inputs.prepared.write(snapshotPath));
    const snapshot = await retain(
      state,
      snapshotPath,
      inputs.prepared.identity.byteLength,
      inputs.prepared.identity.sha256,
      (offset, chunk) =>
        verifyPreparedAgentSnapshotChunk(inputs.prepared, offset, chunk),
    );
    check(state);
    const view = inputs.artifacts.view;
    const artifact = (name: keyof typeof view.files, relative: string) => ({
      path: join(view.packageRoot, relative),
      ...view.files[name],
    });
    const wire = wireSchema.parse({
      schemaVersion: 1,
      sourceRevision: NATIVE_PROFILE_SOURCE,
      designSha256: NATIVE_PROFILE_DESIGN,
      bootstrapDigest: view.manifest.bootstrapDigest,
      requestBinding: inputs.prepared.identity.requestBinding,
      hostConnectionId: inputs.lease.identity.connectionId,
      provider: "badlands",
      model: inputs.lease.identity.model,
      datasetId: inputs.prepared.snapshot.dataset.id,
      store: inputs.prepared.snapshot.store,
      list: inputs.prepared.snapshot.list,
      snapshot,
      artifacts: {
        packageRoot: view.packageRoot,
        manifest: artifact("manifest", "cellar-native-manifest.json"),
        native: artifact("native", "cellar-codex.exe"),
        node: artifact("node", "node.exe"),
        server: artifact("server", "build/index.js"),
        mcp: artifact("mcp", "build/mcp.js"),
      },
    });
    const bytes = Buffer.from(JSON.stringify(wire));
    if (!bytes.length || bytes.length > MAX_NATIVE_LAUNCH_BYTES)
      throw unavailable();
    const contextPath = join(requestDirectory, "context.json");
    check(state);
    const writer = await open(contextPath, "wx");
    state.handles.add(writer);
    check(state);
    await checked(state, () => writer.writeFile(bytes));
    check(state);
    await writer.close();
    state.handles.delete(writer);
    check(state);
    const descriptor = await retain(
      state,
      contextPath,
      bytes.length,
      createHash("sha256").update(bytes).digest("hex"),
      (offset, chunk) => {
        if (!bytes.subarray(offset, offset + chunk.byteLength).equals(chunk))
          throw unavailable();
      },
    );
    check(state);
    await checked(state, () => recheckNativeProfileArtifacts(inputs.artifacts));
    for (const retained of state.retained) {
      await digestRetained(state, retained);
      check(state);
    }
    const token = Object.freeze({
      view: freeze({ dataRoot, requestDirectory, wire, descriptor }),
      toJSON() {
        throw unavailable();
      },
    }) as unknown as NativeLaunchContext;
    owners.set(token, state);
    return token;
  } catch (error) {
    state.closed = true;
    if (state.claimed) {
      try {
        await cleanup(state);
      } catch {
        unpublishedCleanup.add(state);
        throw unavailable();
      }
    }
    rethrow(error);
  } finally {
    preparing = false;
  }
}
function stateFor(token: NativeLaunchContext) {
  const state = owners.get(token);
  if (!state || state.closed || state.work) throw unavailable();
  return state;
}
/** Call before context use; full artifact and private byte checks remain required. */
export async function recheckNativeLaunchContext(
  token: NativeLaunchContext,
): Promise<void> {
  const state = stateFor(token);
  const work = Promise.resolve().then(async () => {
    try {
      await checked(state, () =>
        recheckNativeProfileArtifacts(state.artifacts),
      );
      for (const retained of state.retained) {
        await digestRetained(state, retained);
        check(state);
      }
    } catch (error) {
      state.closed = true;
      await cleanup(state);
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
    await cleanup(state);
    rethrow(error);
  }
}
/** Explicit descriptor only. Every value is checked again when SDK copies it;
 * no key lookup, ambient credential copying or native serving occurs here. */
export function nativeLaunchEnvironment(
  token: NativeLaunchContext,
): Readonly<Record<string, string>> {
  const state = stateFor(token);
  try {
    check(state);
  } catch (error) {
    state.closed = true;
    rethrow(error);
  }
  const descriptor = token.view.descriptor;
  const values = {
    CELLAR_DATA_DIR: token.view.dataRoot,
    CELLAR_LAUNCH_CONTEXT_PATH: descriptor.path,
    CELLAR_LAUNCH_CONTEXT_DEV: descriptor.dev,
    CELLAR_LAUNCH_CONTEXT_INO: descriptor.ino,
    CELLAR_LAUNCH_CONTEXT_BYTES: String(descriptor.bytes),
    CELLAR_LAUNCH_CONTEXT_SHA256: descriptor.sha256,
  };
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(values))
    Object.defineProperty(environment, key, {
      enumerable: true,
      get() {
        const current = stateFor(token);
        try {
          check(current);
        } catch (error) {
          current.closed = true;
          rethrow(error);
        }
        return value;
      },
    });
  return Object.freeze(environment);
}
export async function closeNativeLaunchContext(
  token: NativeLaunchContext,
): Promise<void> {
  const state = owners.get(token);
  if (!state) throw unavailable();
  if (state.closing) return state.closing;
  state.closed = true;
  state.closing = (async () => {
    if (state.work) {
      try {
        await state.work;
      } catch {
        /* failed closed */
      }
    }
    await cleanup(state);
  })();
  try {
    await state.closing;
  } catch (error) {
    state.closing = undefined;
    throw error;
  }
}
