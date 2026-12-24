// Provider and credential settings shared by the settings UI and the app shell.
// The credential itself never lives here: only the destination it belongs to.

export type ProviderId = "badlandslabs" | "openrouter" | "openai" | "anthropic";
export type ProtocolId = "responses" | "chat" | "messages";
export type AuthId = "bearer" | "x-api-key";
export type EngineId = "claude" | "codex";

export type ProviderConfig = {
  provider: ProviderId;
  baseUrl: string;
  protocol: ProtocolId | "";
  model: string;
  auth: AuthId;
  remember: boolean;
  noAuth: boolean;
};

const PRESETS: Record<ProviderId, ProviderConfig> = {
  badlandslabs: {
    provider: "badlandslabs",
    baseUrl: "https://api.badlandslabs.com/v1",
    protocol: "",
    model: "badlands/auto",
    auth: "bearer",
    remember: false,
    noAuth: false,
  },
  openrouter: {
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    protocol: "",
    model: "@preset/auto",
    auth: "bearer",
    remember: false,
    noAuth: false,
  },
  openai: {
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    protocol: "responses",
    model: "",
    auth: "bearer",
    remember: false,
    noAuth: false,
  },
  anthropic: {
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    protocol: "messages",
    model: "",
    auth: "x-api-key",
    remember: false,
    noAuth: false,
  },
};

export const providerIds: ProviderId[] = ["badlandslabs", "openrouter", "openai", "anthropic"];

// OpenRouter is a fixed public destination. The address is not offered for
// editing and the standard native form is what the host stores.
export const STANDARD_OPENROUTER_BASE = "https://openrouter.ai/api/v1";
export const STANDARD_BADLANDS_BASE = "https://api.badlandslabs.com/v1";


export const providerDefaults = (provider: ProviderId): ProviderConfig => ({
  ...PRESETS[provider],
});

export const defaultProviderConfig = (): ProviderConfig => providerDefaults("badlandslabs");

export function normalizeProviderConfig(
  raw?: Partial<ProviderConfig> | null,
): ProviderConfig {
  const provider: ProviderId =
    raw && providerIds.includes(raw.provider as ProviderId)
      ? (raw.provider as ProviderId)
      : "openrouter";
  const preset = providerDefaults(provider);
  const protocolRaw = raw?.protocol;
  const protocol: ProtocolId | "" =
    provider === "openrouter" || provider === "badlandslabs"
      ? ""
      : protocolRaw === "responses" ||
          protocolRaw === "chat" ||
          protocolRaw === "messages"
        ? protocolRaw
        : preset.protocol;
  const auth: AuthId =
    provider === "anthropic"
      ? raw?.auth === "bearer"
        ? "bearer"
        : "x-api-key"
      : "bearer";
  return {
    provider,
    baseUrl:
      provider === "badlandslabs"
        ? STANDARD_BADLANDS_BASE
        : typeof raw?.baseUrl === "string" && raw.baseUrl.trim()
        ? raw.baseUrl
        : preset.baseUrl,
    protocol,
    model:
      typeof raw?.model === "string" && raw.model.trim()
        ? raw.model
        : preset.model,
    auth,
    remember: raw?.remember === true,
    noAuth: raw?.noAuth === true,
  };
}

export function isLoopbackUrl(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  try {
    const url = new URL(text);
    const host = url.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

// A plain http address is only accepted for a service on this computer.
export function isSafeBaseUrl(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.protocol === "http:" && !isLoopbackUrl(text)) return false;
    if (url.username || url.password) return false;
    if (url.search || url.hash) return false;
    return true;
  } catch {
    return false;
  }
}

export const enginesForProvider = (provider: ProviderId): EngineId[] => {
  if (provider === "anthropic") return ["claude"];
  if (provider === "openai") return ["codex"];
  return ["claude", "codex"];
};

export const engineForProvider = (
  provider: ProviderId,
  preferred: EngineId,
): EngineId => {
  const allowed = enginesForProvider(provider);
  return allowed.includes(preferred) ? preferred : allowed[0];
};

// A destination is the service plus its base URL. A saved key belongs to one
// destination only and is never carried to another. Only the canonical
// trailing /v1 is dropped, because it is the default of the known services.
// Any other version or path names a different service and stays distinct.
const trimBase = (value: string) =>
  value.trim().replace(/\/+$/, "").replace(/\/v1$/, "");

// The address a destination really uses. OpenRouter always resolves to its
// fixed public endpoint, so the stored and the typed form stay comparable.
export const effectiveBaseUrl = (config: {
  provider: ProviderId;
  baseUrl: string;
}): string => {
  const base = config.baseUrl.trim();
  if (config.provider === "badlandslabs") return STANDARD_BADLANDS_BASE;
  if (config.provider !== "openrouter") return base;
  if (!base || trimBase(base) === trimBase(STANDARD_OPENROUTER_BASE))
    return STANDARD_OPENROUTER_BASE;
  return base;
};

export const destinationOf = (config: {
  provider: ProviderId;
  baseUrl: string;
}): string => `${config.provider}|${trimBase(effectiveBaseUrl(config))}`;

export const sameDestination = (
  left: { provider: ProviderId; baseUrl: string },
  right: { provider: ProviderId; baseUrl: string },
): boolean => destinationOf(left) === destinationOf(right);

// The body sent to the host. The fixed OpenRouter destination is submitted
// without an address, so the host applies its standard endpoint and its
// standard preset model.
export const submittedConfig = (
  config: ProviderConfig,
): ProviderConfig & { key?: string } => {
  if (config.provider === "badlandslabs")
    return {
      ...config,
      baseUrl: STANDARD_BADLANDS_BASE,
      protocol: "",
      auth: "bearer",
      noAuth: false,
    };
  if (config.provider !== "openrouter")
    return { ...config, noAuth: config.noAuth };
  const base = config.baseUrl.trim();
  const standard =
    !base || trimBase(base) === trimBase(STANDARD_OPENROUTER_BASE);
  return {
    ...config,
    baseUrl: standard ? "" : base,
    protocol: "",
    auth: "bearer",
    noAuth: false,
  };
};
