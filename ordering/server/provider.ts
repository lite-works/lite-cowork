import { randomUUID } from "node:crypto";

type Configuration = Readonly<{
  enabled: boolean;
  provider: "runtime" | "badlands";
  model?: string;
}>;
type ServingConfiguration = Readonly<{
  enabled: true;
  provider: "badlands";
  key: string;
  model: string;
}>;
type ProviderIdentity = Readonly<{
  connectionId: string;
  provider: "badlands";
  model: string;
}>;
/** A host-memory capability; its public identity is not native attestation. */
export interface ProviderLease {
  readonly identity: ProviderIdentity;
  readonly signal: AbortSignal;
}
interface Selection {
  serving: ServingConfiguration;
  identity: ProviderIdentity;
  controller: AbortController;
}
let active: Selection | null = null;
const issuedLeases = new WeakMap<ProviderLease, Selection>();
let pending: { key: string; models: string[]; expires: number } | null = null;
let discoveryVersion = 0;
const revoked =
  "AGENT_ACCESS_REVOKED: provider access changed; verify the key and start a new analysis.";

function revokeActiveSelection() {
  const previous = active;
  active = null;
  previous?.controller.abort(new Error(revoked));
}

export function runtimeConfiguration(): Configuration {
  return Object.freeze({
    enabled: active !== null,
    provider: "badlands",
    ...(active ? { model: active.identity.model } : {}),
  });
}
export function providerConnected() {
  return active !== null;
}
// Kept for callers that historically used provider access as a workspace gate.
export function workspaceReady() {
  return providerConnected();
}
/** Issued only from the private selection created by verified catalog membership. */
export function captureProviderLease(): ProviderLease {
  if (!active)
    throw new Error(
      "AGENT_KEY_REQUIRED: connect a verified AI service API key to use this workspace.",
    );
  const lease = Object.freeze({
    identity: active.identity,
    signal: active.controller.signal,
  });
  issuedLeases.set(lease, active);
  return lease;
}
export function assertProviderLease(lease: ProviderLease): void {
  const selection = issuedLeases.get(lease);
  if (!selection || selection !== active || selection.controller.signal.aborted)
    throw new Error(revoked);
}
/** The serving adapter uses credentials synchronously after the current-lease check. */
export function withProviderLease<T>(
  lease: ProviderLease,
  serve: (configuration: ServingConfiguration) => T,
): T {
  assertProviderLease(lease);
  return serve(issuedLeases.get(lease)!.serving);
}
/** Late errors still redact the captured credential after its selection is revoked. */
export function redactProviderLeaseError(
  lease: ProviderLease,
  message: string,
): string {
  return redactProviderError(message, issuedLeases.get(lease)?.serving.key);
}

/** Only the verified in-memory selection can authorize this fixed HTTP edge. */
export async function requestProviderCompletion(
  lease: ProviderLease,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await withProviderLease(lease, (configuration) =>
    fetch(process.env.LILE_ORDERING_GATEWAY + "/chat", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${configuration.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...payload, model: configuration.model }),
      signal: AbortSignal.any([signal, lease.signal]),
      redirect: "error",
    }),
  );
  assertProviderLease(lease);
  const reader = response.body?.getReader();
  if (!reader)
    throw new Error("AGENT_PROVIDER: AI service returned an empty response.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      assertProviderLease(lease);
      signal.throwIfAborted();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > (response.ok ? 2_000_000 : 8192)) {
        await reader.cancel();
        throw new Error(
          "AGENT_PROVIDER: AI service response exceeded the analysis limit.",
        );
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!response.ok) {
    let detail = "Check the selected model and account access.";
    try {
      const body = JSON.parse(text);
      if (typeof body.error?.message === "string") detail = body.error.message;
    } catch {
      /* A provider HTML error is not user-facing diagnostic text. */
    }
    throw new Error(
      `AGENT_PROVIDER: AI service returned HTTP ${response.status}: ${redactProviderLeaseError(lease, detail)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("AGENT_PROVIDER: AI service returned invalid JSON.");
  }
}
export function publicProviderState() {
  const config = runtimeConfiguration();
  return {
    liveEnabled: config.enabled,
    provider: config.enabled ? "AI service" : null,
    model: null,
    providerConnected: providerConnected(),
    workspaceReady: providerConnected(),
  };
}
export function disconnectProvider() {
  revokeActiveSelection();
  pending = null;
  discoveryVersion++;
  return publicProviderState();
}
// Only an ephemeral local capability reaches this service. The Windows host
// validates the preset directly and never puts the AI service key in Node.
export async function discoverBadlands() {
  const version = ++discoveryVersion;
  revokeActiveSelection();
  pending = null;
  const key = process.env.LILE_ORDERING_TOKEN;
  if (!key) throw new Error("Start Ordering through Lite Cowork.");
  const response = await fetch(process.env.LILE_ORDERING_GATEWAY + "/verify", {
    method: "POST", headers: { Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(65000), redirect: "error",
  });
  if (!response.ok || version !== discoveryVersion)
    throw new Error("Verify your encrypted AI service credential and configured model in Lite Cowork Settings.");
  const models = ["@preset/auto"];
  pending = { key, models, expires: Date.now() + 600000 };
  return { models };
}
export function selectProvider(input: {
  provider: "runtime" | "badlands";
  model?: string;
}) {
  if (input.provider === "runtime") {
    throw new Error(
      "AGENT_KEY_REQUIRED: connect a verified AI service API key to use this workspace.",
    );
  } else {
    if (pending && pending.expires < Date.now()) pending = null;
    if (
      !pending ||
      pending.expires < Date.now() ||
      !input.model ||
      !pending.models.includes(input.model)
    )
      throw new Error(
        "AI_SERVICE_CONFIG: verify the key and select an accessible model first.",
      );
    revokeActiveSelection();
    active = {
      serving: Object.freeze({
        provider: "badlands",
        enabled: true,
        key: pending.key,
        model: input.model,
      }),
      identity: Object.freeze({
        connectionId: randomUUID(),
        provider: "badlands",
        model: input.model,
      }),
      controller: new AbortController(),
    };
    discoveryVersion++;
    pending = null;
  }
  return publicProviderState();
}
export function redactProviderError(message: string, key?: string) {
  return (key ? message.split(key).join("[redacted]") : message)
    .replace(/openrouter|badlands|@preset\/auto/gi, "AI service")
    .replace(/(?:sk-|gho_)[A-Za-z0-9_-]+/g, "[redacted]")
    .slice(0, 250);
}
