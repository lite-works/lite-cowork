import { useEffect, useState } from "react";
import { Globe, Monitor, ShieldCheck, RefreshCw } from "lucide-react";
import { request } from "./api";
import "./nativeTools.css";

type Surface = "desktop" | "browser";
export type Selection = Partial<Record<Surface, string>>;
type Approval = {
  id: string;
  task: string;
  surface: Surface;
  context: string;
  target: string;
  action: string;
  value?: string;
};
type Status = {
  windowsDiscovered?: boolean;
  chromeDiscovered?: boolean;
  computer: boolean;
  browser: boolean;
  computerIssue?: string;
  browserIssue?: string;
  issue?: string;
  pending?: Approval[];
};
type Target = { id: string; label: string };
const endpoint = "/api/native-tools";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const send = (action: string, args: object = {}) =>
  request<Status>(endpoint, {
    method: "POST",
    body: JSON.stringify({ action, ...args }),
  });

export function useNativeTools(active: boolean, running: boolean) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [selection, select] = useState<Selection>({});
  useEffect(() => {
    if (!active && !running) return;
    let stopped = false;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const data = await request<Status>(endpoint);
        if (!stopped) {
          setStatus(data);
          setError("");
        }
      } catch (e) {
        if (!stopped) setError(message(e));
      } finally {
        if (!stopped && running) timer = window.setTimeout(refresh, 2000);
      }
    };
    if (!busy) void refresh();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [active, running, busy]);
  const update = async (action: string, args?: object) => {
    setBusy(true);
    setFailure("");
    setError("");
    try {
      setStatus(await send(action, args));
      if (!["approve", "deny", "check"].includes(action)) select({});
      return true;
    } catch (e) {
      setFailure(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { status, error: failure || error, busy, selection, select, update };
}
type Props = { io: ReturnType<typeof useNativeTools>; zh: boolean };

export function Capabilities({ io, zh }: Props) {
  const { status: s, busy, update, error } = io;
  return (
    <section className="native-tools native-tools-card" aria-busy={busy}>
      <div className="native-tools-row">
        <strong>{zh ? "桌面与浏览器" : "Desktop and browser"}</strong>
        <button disabled={busy} onClick={() => void update("check")}>
          <RefreshCw size={14} /> {zh ? "检查连接" : "Check connections"}
        </button>
      </div>
      {(["computer", "browser"] as const).map((key) => {
        const desktop = key === "computer";
        const discovered = desktop ? s?.windowsDiscovered : s?.chromeDiscovered;
        const issue = desktop ? s?.computerIssue : s?.browserIssue;
        return (
          <div className="native-tools-line" key={key}>
            <div className="native-tools-row">
              {desktop ? <Monitor size={16} /> : <Globe size={16} />}
              {desktop ? "Windows MCP" : "Chrome DevTools MCP"}
              <span role="status">
                {busy || (!s && !error)
                  ? zh
                    ? "检查中…"
                    : "Checking…"
                  : error
                    ? zh
                      ? "未知"
                      : "Unknown"
                    : s?.[key]
                      ? zh
                        ? "可用"
                        : "Ready"
                      : discovered
                        ? zh
                          ? "已发现工具，待验证操作"
                          : "Tools found, actions unverified"
                        : issue
                          ? zh
                            ? "未连接"
                            : "Unavailable"
                          : zh
                            ? "待检查"
                            : "Not checked"}
              </span>
            </div>
            {issue && <small>{issue}</small>}
          </div>
        );
      })}
      {(error || s?.issue) && <p role="alert">{error || s?.issue}</p>}
      <p>
        {zh
          ? "在任务中选择允许读取的窗口或标签页。写入前，小一会请你确认。"
          : "Choose a window or tab in your task. You'll be asked before changes are made."}
      </p>
    </section>
  );
}
function TargetPicker({
  io,
  zh,
  surface,
  disabled,
}: Props & { surface: Surface; disabled: boolean }) {
  const [items, setItems] = useState<Target[]>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const desktop = surface === "desktop";
  const label = desktop
    ? zh
      ? "选择窗口"
      : "Choose window"
    : zh
      ? "选择 Chrome 标签页"
      : "Choose Chrome tab";
  const load = async () => {
    setLoading(true);
    setError("");
    io.select((prev) => ({ ...prev, [surface]: undefined }));
    try {
      const data = await request<{ targets: Target[] }>(
        endpoint + "/targets?surface=" + surface,
      );
      setItems(data.targets ?? []);
      if (!data.targets?.length)
        setError(
          zh
            ? "未找到可用目标，请检查连接。"
            : "No targets available. Check the connection.",
        );
    } catch (e) {
      setError(message(e));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="native-tools-target">
      <div className="native-tools-row">
        {desktop ? <Monitor size={15} /> : <Globe size={15} />}
        {items?.length ? (
          <select
            disabled={disabled || loading}
            aria-label={label}
            value={io.selection[surface] || ""}
            onChange={(e) =>
              io.select((prev) => ({
                ...prev,
                [surface]: e.target.value || undefined,
              }))
            }
          >
            <option value="">
              {desktop
                ? zh
                  ? "不使用电脑"
                  : "Computer off"
                : zh
                  ? "不使用浏览器"
                  : "Browser off"}
            </option>
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        ) : null}
        <button
          disabled={disabled || loading}
          onClick={() => void load()}
          aria-label={label}
        >
          {loading ? "…" : items?.length ? <RefreshCw size={14} /> : label}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function Targets({ io, zh, disabled }: Props & { disabled: boolean }) {
  const s = io.status;
  if (io.error || (!s?.computer && !s?.browser)) return null;
  return (
    <div className="native-tools native-tools-targets">
      <div className="native-tools-row">
        <strong>{zh ? "操作范围" : "Access"}</strong>
        {s.computer && (
          <TargetPicker io={io} zh={zh} surface="desktop" disabled={disabled} />
        )}
        {s.browser && (
          <TargetPicker io={io} zh={zh} surface="browser" disabled={disabled} />
        )}
      </div>
      {(io.selection.desktop || io.selection.browser) && (
        <p>
          {zh
            ? "开始即允许模型读取所选目标。确认的操作会立即生效，丢弃文件更改无法撤销。"
            : "Starting lets the model read selected targets. Approved actions happen immediately and cannot be undone by discarding file changes."}
        </p>
      )}
    </div>
  );
}

export function ApprovalPrompt({ io, zh, task }: Props & { task: string }) {
  const item = io.status?.pending?.find((p) => p.task === task);
  if (!item) return null;
  return (
    <section
      className="native-tools native-tools-card native-tools-approval"
      aria-live="polite"
      key={item.id}
    >
      <div className="native-tools-row">
        <ShieldCheck size={17} />
        <strong>{zh ? "确认本次操作" : "Review this action"}</strong>
      </div>
      <p>
        {item.surface === "browser" ? "Chrome" : "Windows"} ·{" "}
        <bdi>{item.context}</bdi>
      </p>
      <dl>
        <dt>{zh ? "操作" : "Action"}</dt>
        <dd>{item.action}</dd>
        <dt>{zh ? "控件" : "Control"}</dt>
        <dd>
          <bdi>{item.target}</bdi>
        </dd>
        {item.value !== undefined && (
          <>
            <dt>{zh ? "内容" : "Value"}</dt>
            <dd>
              <bdi>{JSON.stringify(item.value)}</bdi>
            </dd>
          </>
        )}
      </dl>
      <p>
        {zh
          ? "操作会立即生效，无法通过丢弃文件更改来撤销。"
          : "This acts immediately. Discarding file changes will not undo it."}
      </p>
      {io.error && <p role="alert">{io.error}</p>}
      <div className="native-tools-row">
        <button
          disabled={io.busy}
          onClick={() => void io.update("deny", { id: item.id })}
        >
          {zh ? "拒绝" : "Deny"}
        </button>
        <button
          disabled={io.busy}
          className="native-tools-primary"
          onClick={() => void io.update("approve", { id: item.id })}
        >
          {zh ? "仅允许一次" : "Allow once"}
        </button>
      </div>
    </section>
  );
}
