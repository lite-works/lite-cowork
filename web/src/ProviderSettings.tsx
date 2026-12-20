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
    service: "服务提供商",
    openrouter: "OpenRouter",
    openai: "OpenAI",
    anthropic: "Anthropic",
    model: "模型",
    modelHint:
      "@preset/auto 使用工作区预设；openrouter/auto 使用 OpenRouter 公共自动路由。",
    missingPreset:
      "@preset/auto 需要工作区预设。请在工作区选择预设，或明确选择 openrouter/auto。",
    workspacePreset: "工作区预设 · @preset/auto",
    openRouterAuto: "OpenRouter 自动路由 · openrouter/auto",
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
    keyInUse: "已有密钥，输入新密钥可替换",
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
    verifyKey: "验证 API 密钥",
    testModel: "测试模型（可能产生费用）",
    testing: "检查中…",
    testHint: "检查前会先保存设置。密钥验证不会调用模型；模型测试可能产生费用。",
    remove: "删除已保存的密钥",
    removing: "删除中…",
    removeConfirm: "删除本机保存的密钥和服务设置？",
    removeYes: "删除",
    cancel: "取消",
    saved: "设置已保存。",
    notConfigured: "尚未配置",
    configured: "已配置",
    configuredHint: "已配置不代表已验证。",
    keyStored: "本机已保存密钥。",
    keySessionOnly: "密钥仅在本次会话中有效。",
    noAuthKey: "此服务不使用密钥。",
    noKeyStored: "本机尚未保存密钥。",
    engineNote: "当前服务只支持该代理。",
    claudeOnly: "当前服务仅支持 Claude Code。",
    codexOnly: "当前服务仅支持 Codex。",
  },
  en: {
    service: "Provider",
    openrouter: "OpenRouter",
    openai: "OpenAI",
    anthropic: "Anthropic",
    model: "Model",
    modelHint:
      "@preset/auto uses a workspace preset; openrouter/auto uses OpenRouter's public automatic routing.",
    missingPreset:
      "@preset/auto needs a workspace preset. Choose one in the workspace, or explicitly select openrouter/auto.",
    workspacePreset: "Workspace preset · @preset/auto",
    openRouterAuto: "OpenRouter automatic routing · openrouter/auto",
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
    keyInUse: "Key configured. Enter a new key to replace it.",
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
    verifyKey: "Verify API key",
    testModel: "Test model (may cost)",
    testing: "Testing…",
    testHint:
      "Checks save settings first. Key verification does not call a model; model tests may incur usage.",
    remove: "Remove saved key",
    removing: "Removing…",
    removeConfirm:
      "Remove the saved key and service settings from this computer?",
    removeYes: "Remove",
    cancel: "Cancel",
    saved: "Settings saved.",
    notConfigured: "Not configured yet",
    configured: "Configured",
    configuredHint: "Configured does not mean verified.",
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
  onVerify,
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
  onVerify: (key: string) => Promise<void>;
  onTest: (key: string) => Promise<void>;
  onClear: () => Promise<void>;
}) {
  const c = copy[lang];
  // The credential lives only here, in memory, and only while it is typed.
  const [key, setKey] = useState("");
  const [reveal, setReveal] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const actions = useRef<HTMLDivElement>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (confirmRemove) {
      confirmation.current?.scrollIntoView({ block: "nearest" });
    } else if (status) {
      actions.current?.scrollIntoView({ block: "nearest" });
    }
  }, [confirmRemove, status]);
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
  const [envStatus,setEnvStatus] = useState("");
  const currentConfig = useRef(config);
  currentConfig.current = config;
  const fixed = config.provider === "openrouter";
  const modelMissing = !config.model.trim() && !fixed;
  const baseMissing = !fixed && !config.baseUrl.trim();
  const baseInvalid =
    !fixed && !!config.baseUrl.trim() && !isSafeBaseUrl(config.baseUrl);
  // The legacy cache is inert. It only matters while the service has no
  // working credential of its own.
  const legacyActive = legacyKey && !ready;
  const keyMissing =
    !config.noAuth && !key.trim() && (destinationChanged || legacyActive);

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
    const fixed = next === "openrouter";
    const known = [
      "",
      STANDARD_OPENROUTER_BASE,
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
      model: fixed
        ? preset.model
        : config.model.trim() === "@preset/auto"
          ? ""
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
    id === "openrouter"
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
      {busy && (
        <small className="provider-saving" role="status">
          {c.saving}
        </small>
      )}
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
      <small className="provider-note configured-hint">{c.configuredHint}</small>

      <div className="provider-field">
        <span className="provider-field-label" id="provider-service-label">
          {c.service}
        </span>
        <div className="segmented" role="group" aria-labelledby="provider-service-label">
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
          placeholder="@preset/auto"
          onChange={(event) =>
            onConfig({ ...config, model: event.target.value })
          }
        />
        <small className="provider-note">
          {fixed
            ? config.model.trim()
              ? c.modelHint
              : c.missingPreset
            : c.modelRequired}
        </small>
        {fixed && (
          <div className="provider-model-options" role="group" aria-label={c.model}>
            <button
              type="button"
              data-testid="model-preset"
              aria-pressed={config.model.trim() === "@preset/auto"}
              className={config.model.trim() === "@preset/auto" ? "selected" : ""}
              onClick={() => onConfig({ ...config, model: "@preset/auto" })}
            >
              {c.workspacePreset}
            </button>
            <button
              type="button"
              data-testid="model-openrouter-auto"
              aria-pressed={config.model.trim() === "openrouter/auto"}
              className={config.model.trim() === "openrouter/auto" ? "selected" : ""}
              onClick={() => onConfig({ ...config, model: "openrouter/auto" })}
            >
              {c.openRouterAuto}
            </button>
          </div>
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
            placeholder={ready && !destinationChanged && !config.noAuth ? c.keyInUse : c.keyPlaceholder}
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
        {fixed && <label>
          {lang==="zh"?"从 .env 载入 OpenRouter 密钥":"Load OpenRouter key from .env"}
          <input type="file" onChange={async e=>{
            const file=e.target.files?.[0];
            e.target.value="";
            if (!file) return;
            try {
              if(file.size>1048576) throw Error();
              const value=(await file.text()).match(/^\s*(?:export\s+)?OPENROUTER_API_KEY\s*=\s*["']?([^\s"'#]+)["']?\s*(?:#.*)?$/m)?.[1];
              if (!value) throw Error();
              if (currentConfig.current!==config) return;
              setReveal(false);
              setKey(value);
              onConfig({...config,remember:false});
              setEnvStatus(lang==="zh"?"已载入，请验证":"Loaded. Run verification.");
            } catch {setEnvStatus(lang==="zh"?"无法读取 OPENROUTER_API_KEY":"Could not read OPENROUTER_API_KEY")}
          }}/>
          <small role="status">{envStatus}</small>
        </label>}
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

      <div className="provider-actions" ref={actions}>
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
        {fixed ? (
          <>
            <button
              type="button"
              className="secondary-button connection-check"
              data-testid="check-connection"
              disabled={busy || problems.length > 0}
              onClick={() => void onVerify(key.trim())}
            >
              {busy ? <LoaderCircle size={14} className="spin" /> : <ShieldAlert size={14} />}
              {c.verifyKey}
            </button>
            <button
              type="button"
              className="secondary-button model-check"
              data-testid="test-model"
              disabled={busy || problems.length > 0}
              onClick={() => void onTest(key.trim())}
            >
              {busy ? <LoaderCircle size={14} className="spin" /> : <Activity size={14} />}
              {c.testModel}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="secondary-button connection-check"
            data-testid="check-connection"
            disabled={busy || problems.length > 0}
            onClick={() => void onTest(key.trim())}
          >
            {busy ? <LoaderCircle size={14} className="spin" /> : <Activity size={14} />}
            {c.testModel}
          </button>
        )}
        <button
          type="button"
          className="secondary-button provider-remove"
          data-testid="clear-key"
          disabled={busy}
          onClick={() => setConfirmRemove(true)}
        >
          <Trash2 size={14} />
          {c.remove}
        </button>
      </div>
      {confirmRemove && (
        <div className="provider-confirm" data-testid="clear-key-confirm" ref={confirmation}>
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
