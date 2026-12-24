import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  Save,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import {
  destinationOf,
  isLoopbackUrl,
  isSafeBaseUrl,
  providerDefaults,
  providerIds,
  sameDestination,
  STANDARD_OPENROUTER_BASE,
  type AuthId,
  type ProtocolId,
  type ProviderConfig,
  type ProviderId,
} from "./provider";
import type { Lang } from "./viewers/language";

const copy = {
  zh: {
    service: "AI 服务",
    providerLabel: "服务商",
    badlandslabs: "Badlands Labs",
    firstUseDefault:
      "首次使用时，Lite Cowork 默认选择 Badlands Labs。在设置中输入 Badlands API key 并保存。保存不会发送测试请求。已有配置继续使用原来的服务商。",
    openrouter: "OpenRouter",
    openai: "OpenAI",
    anthropic: "Anthropic",
    model: "模型",
    modelHint:
      "留空或使用 @preset/auto 时需要已配置的工作区预设，也可直接填写具体模型。",
    missingPreset:
      "@preset/auto 需要工作区预设：请在工作区选择预设，或在此填写具体模型。",
    modelRequired: "请填写要使用的模型。",
    baseUrl: "接口地址",
    baseUrlHint: "填写服务接口地址，OpenAI 与 Anthropic 必填。",
    baseRequired: "请填写服务接口地址。",
    baseInvalid:
      "请填写完整的 http:// 或 https:// 地址（非本机地址必须使用 https）。",
    protocol: "协议",
    responses: "Responses",
    chat: "Chat Completions",
    messages: "Messages",
    chatNote: "Codex 通过 Chat Completions 适配器运行。",
    auth: "鉴权方式",
    bearer: "Bearer 令牌",
    xapi: "x-api-key 请求头",
    noAuth: "不使用鉴权（仅限本机地址）",
    noAuthHint: "仅适用于运行在本机的服务。",
    noAuthBlocked:
      "只有本机回环地址（例如 http://127.0.0.1:1234）才能关闭鉴权。",
    key: "API 密钥",
    keyPlaceholder: "粘贴 API 密钥",
    keyHint: "密钥只发送到已配置的服务。",
    reveal: "显示密钥",
    hide: "隐藏密钥",
    clearInput: "清空输入",
    remember: "在这台电脑上记住密钥",
    rememberWarning:
      "记住密钥会以明文保存在本机。保持关闭则密钥仅在本次会话中有效。",
    legacyNotice:
      "旧版本的加密密钥无法继续使用，请重新输入密钥后再使用 AI 功能。",
    destinationNotice:
      "已保存的密钥只属于原来的服务，换到新目标后需要重新输入。",
    keyRequiredNew: "请先为新的服务输入密钥再保存。",
    keyRequiredLegacy: "请重新输入密钥以替换旧版本密钥。",
    save: "保存设置",
    saving: "保存中…",
    test: "检查连接",
    testing: "检查中…",
    testHint: "连接检查会先保存当前设置，再测试已保存的设置。",
    remove: "删除已保存的密钥",
    removing: "删除中…",
    removeConfirm: "删除本机保存的密钥和服务设置？",
    removeYes: "删除",
    cancel: "取消",
    saved: "设置已保存。",
    notConfigured: "尚未配置",
    configured: "已配置",
    keyStored: "本机已保存密钥。",
    keySessionOnly: "密钥仅在本次会话中有效。",
    noAuthKey: "此服务不使用密钥。",
    noKeyStored: "本机尚未保存密钥。",
    engineNote: "当前服务只支持该代理。",
    claudeOnly: "当前服务仅支持 Claude Code。",
    codexOnly: "当前服务仅支持 Codex。",
  },
  en: {
    service: "AI service",
    providerLabel: "Provider",
    badlandslabs: "Badlands Labs",
    firstUseDefault:
      "Lite Cowork defaults to Badlands Labs on first use. Enter your Badlands API key in Settings and save it. Saving sends no test request. Existing configurations keep their selected provider.",
    openrouter: "OpenRouter",
    openai: "OpenAI",
    anthropic: "Anthropic",
    model: "Model",
    modelHint:
      "Leaving it blank or using @preset/auto needs a configured workspace preset; you can also type a specific model.",
    missingPreset:
      "@preset/auto needs a workspace preset: choose a preset in the workspace, or type a specific model here.",
    modelRequired: "Enter the model to use.",
    baseUrl: "Base URL",
    baseUrlHint: "Enter the service base URL; required for OpenAI and Anthropic.",
    baseRequired: "Enter the service base URL.",
    baseInvalid:
      "Enter a full http:// or https:// address (https is required off this computer).",
    protocol: "Protocol",
    responses: "Responses",
    chat: "Chat Completions",
    messages: "Messages",
    chatNote: "Codex runs through the Chat Completions adapter.",
    auth: "Authentication",
    bearer: "Bearer token",
    xapi: "x-api-key header",
    noAuth: "No authentication (loopback only)",
    noAuthHint: "Only for a service running on this computer.",
    noAuthBlocked:
      "Authentication can only be turned off for a loopback address such as http://127.0.0.1:1234.",
    key: "API key",
    keyPlaceholder: "Paste the API key",
    keyHint: "The key is sent only to the configured service.",
    reveal: "Show key",
    hide: "Hide key",
    clearInput: "Clear input",
    remember: "Remember this key on this computer",
    rememberWarning:
      "Remembering stores the key as plain text on this computer. Leave it off to keep the key for this session only.",
    legacyNotice:
      "An encrypted key from an earlier version cannot be reused. Enter the key again to use the AI features.",
    destinationNotice:
      "The saved key belongs to the previous service. Enter the key again for the new destination.",
    keyRequiredNew: "Enter the key for the new service before saving.",
    keyRequiredLegacy:
      "Enter the key again to replace the key from the earlier version.",
    save: "Save settings",
    saving: "Saving…",
    test: "Test connection",
    testing: "Testing…",
    testHint:
      "Testing saves the current settings first, then checks the saved settings.",
    remove: "Remove saved key",
    removing: "Removing…",
    removeConfirm:
      "Remove the saved key and service settings from this computer?",
    removeYes: "Remove",
    cancel: "Cancel",
    saved: "Settings saved.",
    notConfigured: "Not configured yet",
    configured: "Configured",
    keyStored: "A key is stored on this computer.",
    keySessionOnly: "The key is valid for this session only.",
    noAuthKey: "This service uses no credential.",
    noKeyStored: "No key is stored on this computer.",
    engineNote: "This service supports that agent only.",
    claudeOnly: "This service supports Claude Code only.",
    codexOnly: "This service supports Codex only.",
  },
};

export type SettingsStatus = {
  tone: "ok" | "error" | "info";
  text: string;
};

export function ProviderSettings({
  lang,
  config,
  savedConfig,
  legacyKey,
  ready,
  busy,
  status,
  onConfig,
  onSave,
  onTest,
  onClear,
}: {
  lang: Lang;
  config: ProviderConfig;
  savedConfig: ProviderConfig | null;
  legacyKey: boolean;
  ready: boolean;
  busy: boolean;
  status: SettingsStatus | null;
  onConfig: (next: ProviderConfig) => void;
  onSave: (key: string) => Promise<void>;
  onTest: (key: string) => Promise<void>;
  onClear: () => Promise<void>;
}) {
  const c = copy[lang];
  // The credential lives only here, in memory, and only while it is typed.
  const [key, setKey] = useState("");
  const [reveal, setReveal] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const destination = destinationOf(config);
  const lastDestination = useRef(destination);

  // A key belongs to one destination. Changing the destination drops the key
  // that was typed for the previous one.
  useEffect(() => {
    if (lastDestination.current !== destination) {
      lastDestination.current = destination;
      setKey("");
      setReveal(false);
    }
  }, [destination]);

  const destinationChanged = savedConfig
    ? !sameDestination(savedConfig, config)
    : false;
  const loopback = isLoopbackUrl(config.baseUrl);
  const fixed = config.provider === "openrouter" || config.provider === "badlandslabs";
  const modelMissing = !config.model.trim() && config.provider !== "openrouter";
  const baseMissing = !fixed && !config.baseUrl.trim();
  const baseInvalid =
    !fixed && !!config.baseUrl.trim() && !isSafeBaseUrl(config.baseUrl);
  // The legacy cache is inert. It only matters while the service has no
  // working credential of its own.
  const legacyActive = legacyKey && !ready;
  const keyMissing =
    !config.noAuth &&
    !key.trim() &&
    (destinationChanged || legacyActive || (config.provider === "badlandslabs" && !ready));

  const problems = useMemo(() => {
    const list: string[] = [];
    if (modelMissing) list.push(c.modelRequired);
    if (baseMissing) list.push(c.baseRequired);
    if (baseInvalid) list.push(c.baseInvalid);
    if (config.noAuth && !loopback) list.push(c.noAuthBlocked);
    if (keyMissing)
      list.push(destinationChanged ? c.keyRequiredNew : c.keyRequiredLegacy);
    return list;
  }, [
    modelMissing,
    baseMissing,
    baseInvalid,
    keyMissing,
    destinationChanged,
    loopback,
    config.noAuth,
    config.provider,
    c,
  ]);

  const changeProvider = (next: ProviderId) => {
    const preset = providerDefaults(next);
    const fixed = next === "openrouter" || next === "badlandslabs";
    const known = [
      "",
      STANDARD_OPENROUTER_BASE,
      providerDefaults("badlandslabs").baseUrl,
      providerDefaults("openai").baseUrl,
      providerDefaults("anthropic").baseUrl,
    ];
    // The fixed destination never carries an address or a model of its own.
    const baseUrl =
      fixed || known.includes(config.baseUrl.trim())
        ? preset.baseUrl
        : config.baseUrl.trim();
    // The credential of the previous destination goes with it.
    setKey("");
    setReveal(false);
    onConfig({
      ...config,
      provider: next,
      protocol: preset.protocol,
      auth: preset.auth,
      baseUrl,
      model:
        config.model.trim() === providerDefaults(config.provider).model
          ? preset.model
          : config.model,
      noAuth: fixed || baseUrl ? false : config.noAuth,
      remember: false,
    });
  };

  const changeBaseUrl = (value: string) => {
    onConfig({
      ...config,
      baseUrl: value,
      noAuth: isLoopbackUrl(value) ? config.noAuth : false,
      remember: false,
    });
  };

  const changeProtocol = (value: ProtocolId) =>
    onConfig({ ...config, protocol: value });
  const changeAuth = (value: AuthId) => {
    setKey("");
    setReveal(false);
    onConfig({ ...config, auth: value });
  };

  const providerLabel = (id: ProviderId) =>
    id === "badlandslabs"
      ? c.badlandslabs
      : id === "openrouter"
        ? c.openrouter
        : id === "openai"
          ? c.openai
          : c.anthropic;
  const engine =
    config.provider === "anthropic"
      ? "claude"
      : config.provider === "openai"
        ? "codex"
        : "";

  return (
    <div className="provider-settings" data-testid="provider-settings">
      <div className="settings-label">
        <span>{c.service}</span>
        {busy && <small>{c.saving}</small>}
      </div>
      <div className="credential-status">
        <span className={`credential-dot ${ready ? "configured" : ""}`} />
        <b>{ready ? c.configured : c.notConfigured}</b>
        <small>
          {config.noAuth
            ? c.noAuthKey
            : !ready
              ? c.noKeyStored
              : config.remember
                ? c.keyStored
                : c.keySessionOnly}
        </small>
      </div>

      <div className="provider-field">
        <span className="provider-field-label">{c.providerLabel}</span>
        <div className="segmented" role="group" aria-label={c.providerLabel}>
          {providerIds.map((id) => (
            <button
              key={id}
              type="button"
              data-testid={`provider-${id}`}
              aria-pressed={config.provider === id}
              className={config.provider === id ? "selected" : ""}
              onClick={() => changeProvider(id)}
            >
              {providerLabel(id)}
            </button>
          ))}
        </div>
        {engine && (
          <small className="provider-note">
            {engine === "claude" ? c.claudeOnly : c.codexOnly}
          </small>
        )}
      </div>

      {config.provider === "badlandslabs" && !ready && (
        <p className="provider-note" data-testid="badlands-first-use">
          {c.firstUseDefault}
        </p>
      )}

      <div className="provider-field">
        <label className="provider-field-label" htmlFor="provider-model">
          {c.model}
        </label>
        <input
          id="provider-model"
          data-testid="provider-model"
          className="settings-input"
          spellCheck={false}
          autoComplete="off"
          value={config.model}
          placeholder={config.provider === "badlandslabs" ? "badlands/auto" : "@preset/auto"}
          onChange={(event) =>
            onConfig({ ...config, model: event.target.value })
          }
        />
        {config.provider !== "badlandslabs" && (
          <small className="provider-note">
            {config.provider === "openrouter"
              ? config.model.trim()
                ? c.modelHint
                : c.missingPreset
              : c.modelRequired}
          </small>
        )}
      </div>

      {!fixed && (
      <div className="provider-field">
        <label className="provider-field-label" htmlFor="provider-base-url">
          {c.baseUrl}
        </label>
        <input
          id="provider-base-url"
          data-testid="provider-base-url"
          className="settings-input"
          spellCheck={false}
          autoComplete="off"
          value={config.baseUrl}
          placeholder="https://api.openai.com/v1"
          onChange={(event) => changeBaseUrl(event.target.value)}
        />
        <small className="provider-note">{c.baseUrlHint}</small>
      </div>
      )}

      {config.provider === "openai" && (
        <div className="provider-field">
          <label className="provider-field-label" htmlFor="provider-protocol">
            {c.protocol}
          </label>
          <select
            id="provider-protocol"
            data-testid="provider-protocol"
            className="settings-input provider-select"
            value={config.protocol}
            onChange={(event) =>
              changeProtocol(event.target.value as ProtocolId)
            }
          >
            <option value="responses">{c.responses}</option>
            <option value="chat">{c.chat}</option>
          </select>
          {config.protocol === "chat" && (
            <small className="provider-note">{c.chatNote}</small>
          )}
        </div>
      )}

      {config.provider === "anthropic" && (
        <div className="provider-field">
          <label className="provider-field-label" htmlFor="provider-auth">
            {c.auth}
          </label>
          <select
            id="provider-auth"
            data-testid="provider-auth"
            className="settings-input provider-select"
            value={config.auth}
            onChange={(event) => changeAuth(event.target.value as AuthId)}
          >
            <option value="x-api-key">{c.xapi}</option>
            <option value="bearer">{c.bearer}</option>
          </select>
        </div>
      )}

      {!fixed && (
      <div className="provider-field provider-checkbox">
        <label>
          <input
            type="checkbox"
            data-testid="provider-no-auth"
            checked={config.noAuth}
            disabled={!loopback}
            onChange={(event) => {
              const next = event.target.checked;
              if (next) {
                setKey("");
                setReveal(false);
              }
              onConfig({
                ...config,
                noAuth: next,
                remember: next ? false : config.remember,
              });
            }}
          />
          <span>{c.noAuth}</span>
        </label>
        <small className="provider-note">
          {loopback ? c.noAuthHint : c.noAuthBlocked}
        </small>
      </div>
      )}

      <div className="provider-field">
        <label className="provider-field-label" htmlFor="provider-key">
          {c.key}
        </label>
        <div className="provider-key-row">
          <KeyRound size={14} />
          <input
            id="provider-key"
            data-testid="provider-key"
            className="settings-input"
            type={reveal ? "text" : "password"}
            spellCheck={false}
            autoComplete="off"
            value={key}
            placeholder={config.provider === "badlandslabs" ? "sk-bld-…" : c.keyPlaceholder}
            disabled={config.noAuth}
            onChange={(event) => setKey(event.target.value)}
          />
          <button
            type="button"
            className="provider-key-action"
            data-testid="reveal-key"
            aria-label={reveal ? c.hide : c.reveal}
            title={reveal ? c.hide : c.reveal}
            disabled={config.noAuth}
            onClick={() => setReveal((value) => !value)}
          >
            {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
          <button
            type="button"
            className="provider-key-action"
            data-testid="clear-key-input"
            aria-label={c.clearInput}
            title={c.clearInput}
            disabled={config.noAuth || !key}
            onClick={() => {
              setKey("");
              setReveal(false);
            }}
          >
            <X size={14} />
          </button>
        </div>
        <small className="provider-note">{c.keyHint}</small>
      </div>

      <div className="provider-field provider-checkbox">
        <label>
          <input
            type="checkbox"
            data-testid="provider-remember"
            checked={config.remember}
            disabled={config.noAuth}
            onChange={(event) =>
              onConfig({ ...config, remember: event.target.checked })
            }
          />
          <span>{c.remember}</span>
        </label>
        <small className="provider-warning">{c.rememberWarning}</small>
      </div>

      {legacyActive && (
        <p className="provider-notice" data-testid="legacy-key-notice">
          <ShieldAlert size={14} />
          {c.legacyNotice}
        </p>
      )}
      {destinationChanged && (
        <p className="provider-notice" data-testid="destination-changed">
          <ShieldAlert size={14} />
          {c.destinationNotice}
        </p>
      )}
      {problems.length > 0 && (
        <ul className="provider-problems" data-testid="provider-problems">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      {status && (
        <p
          className={`provider-status ${status.tone}`}
          data-testid="provider-status"
          role="status"
        >
          {status.text}
        </p>
      )}

      <div className="provider-actions">
        <button
          type="button"
          className="primary-button provider-save"
          data-testid="save-settings"
          disabled={busy || problems.length > 0}
          onClick={() => void onSave(key.trim())}
        >
          {busy ? <LoaderCircle size={14} className="spin" /> : <Save size={14} />}
          {c.save}
        </button>
        <button
          type="button"
          className="secondary-button connection-check"
          data-testid="check-connection"
          disabled={busy || problems.length > 0}
          onClick={() => void onTest(key.trim())}
        >
          {busy ? (
            <LoaderCircle size={14} className="spin" />
          ) : (
            <Activity size={14} />
          )}
          {c.test}
        </button>
        <button
          type="button"
          className="secondary-button"
          data-testid="clear-key"
          disabled={busy}
          onClick={() => setConfirmRemove(true)}
        >
          <Trash2 size={14} />
          {c.remove}
        </button>
      </div>
      {confirmRemove && (
        <div className="provider-confirm" data-testid="clear-key-confirm">
          <span>{c.removeConfirm}</span>
          <button
            type="button"
            className="secondary-button"
            data-testid="clear-key-confirm-yes"
            disabled={busy}
            onClick={() => {
              setConfirmRemove(false);
              void onClear();
            }}
          >
            {c.removeYes}
          </button>
          <button
            type="button"
            className="secondary-button"
            data-testid="clear-key-confirm-no"
            disabled={busy}
            onClick={() => setConfirmRemove(false)}
          >
            {c.cancel}
          </button>
        </div>
      )}
      <small className="provider-note">{c.testHint}</small>
    </div>
  );
}
