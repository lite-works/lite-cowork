import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Button as SdkButton,
  View as SdkView,
  defineApp,
  definePage,
  getLanguage,
  lile,
  mountApp,
  onLanguageChange,
  postToHost,
} from "../../miniapps/sdk/index";
import {
  Package,
  ArrowUpRight,
  Upload,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Search,
  Download,
  Check,
  ArrowRight,
  X,
  SlidersHorizontal,
  Sparkles,
  FileSpreadsheet,
  RefreshCw,
  CircleHelp,
  Building2,
  ClipboardList,
  AlertTriangle,
  Wine,
  ArrowLeftRight,
  LoaderCircle,
} from "lucide-react";
import {
  MAX_OTHER_REPORT_BYTES,
  MAX_HISTORY_XLSX_BYTES,
  MAX_REPORT_BUNDLE_BYTES,
  MAX_TEXT_REPORT_BYTES,
  defaults,
  reportKinds,
  requiredReportKinds,
  type BundleInspection,
  type FileInspection,
  type Dataset,
  type Decision,
  type Evidence,
  type ReportKind,
  type MappingProfile,
  type AgentResult,
  type DiagnosticJob,
  type Action,
  type Store,
  type ForecastBacktestResponse,
  type GlobalForecastBacktestResponse,
  type CalendarPlaceboJob,
} from "./domain";
import { analyzeDemandHistory, type HistoryAnalytics } from "./analytics";
import "./styles.css";
import {
  languageKey,
  readInitialLanguage,
  embeddedParentWindow,
  translator,
  translateError,
  formatMoney,
  formatNumber,
  formatDate,
  type Language,
} from "./i18n";

const mappingFieldsByKind: Record<ReportKind, { key: string; required: boolean }[]> = {
  assortment: [
    { key: "store", required: true }, { key: "sku", required: true },
    { key: "snapshotDate", required: true }, { key: "coverageComplete", required: true },
    { key: "name", required: false }, { key: "category", required: false },
    { key: "brand", required: false }, { key: "packageSize", required: false },
    { key: "casePack", required: false },
  ],
  history: [
    { key: "sku", required: true }, { key: "store", required: true },
    { key: "asOf", required: true }, { key: "unitsSold", required: true },
    { key: "name", required: false }, { key: "category", required: false },
    { key: "stockout", required: false }, { key: "promotion", required: false },
  ],
  calendar: [
    { key: "store", required: true }, { key: "calendarAvailableFrom", required: true },
    { key: "coveredStart", required: true }, { key: "coveredEnd", required: true },
    { key: "coverageComplete", required: true },
    { key: "eventDate", required: false }, { key: "eventType", required: false },
  ],
  inbound: [
    { key: "store", required: true }, { key: "sku", required: true },
    { key: "receiptRef", required: true }, { key: "expectedReceiptDate", required: true },
    { key: "receiptUnits", required: true },
  ],
  reorder: [
    { key: "sku", required: true }, { key: "store", required: true },
    { key: "onHand", required: true }, { key: "sales14", required: true },
    { key: "asOf", required: true }, { key: "name", required: false },
    { key: "category", required: false }, { key: "inTransit", required: false },
    { key: "sales90", required: false }, { key: "casePack", required: false },
    { key: "moq", required: false }, { key: "increment", required: false },
  ],
  reference: [
    { key: "sku", required: true }, { key: "store", required: true },
    { key: "onHand", required: true }, { key: "sales14", required: true },
    { key: "asOf", required: true }, { key: "name", required: false },
    { key: "category", required: false }, { key: "inTransit", required: false },
    { key: "sales90", required: false }, { key: "casePack", required: false },
    { key: "moq", required: false }, { key: "increment", required: false },
  ],
  current: [
    { key: "sku", required: true }, { key: "price", required: true },
    { key: "asOf", required: true }, { key: "promo", required: false },
    { key: "start", required: false }, { key: "end", required: false },
  ],
  future: [
    { key: "sku", required: true }, { key: "price", required: true },
    { key: "asOf", required: true }, { key: "promo", required: false },
    { key: "start", required: false }, { key: "end", required: false },
  ],
};

function ScrollTable({
  children,
  language,
  className,
  scrollLabel,
}: {
  children: React.ReactNode;
  language: Language;
  className?: string;
  scrollLabel?: string;
}) {
  const t = translator(language);
  const viewport = useRef<HTMLDivElement>(null);
  const [progress, setProgress] = useState(0);
  function moveByColumn(direction: -1 | 1) {
    const element = viewport.current;
    const headers = Array.from(element?.querySelectorAll("thead th") ?? []);
    if (!element || headers.length < 2) return;
    const viewportRect = element.getBoundingClientRect();
    const pinnedRight = headers[0].getBoundingClientRect().right;
    const target =
      direction > 0
        ? headers
            .slice(1)
            .find((header) => {
              const rect = header.getBoundingClientRect();
              return rect.left >= pinnedRight - 1 && rect.right > viewportRect.right + 1;
            })
        : [...headers.slice(1)]
            .reverse()
            .find((header) => header.getBoundingClientRect().right <= pinnedRight + 1);
    if (!target) {
      element.scrollLeft = direction > 0 ? element.scrollWidth : 0;
    } else {
      const absoluteLeft =
        target.getBoundingClientRect().left - viewportRect.left + element.scrollLeft;
      const pinnedWidth = headers[0].getBoundingClientRect().width;
      element.scrollLeft = Math.max(
        0,
        Math.min(element.scrollWidth - element.clientWidth, absoluteLeft - pinnedWidth + 1),
      );
    }
    const available = element.scrollWidth - element.clientWidth;
    setProgress(
      available > 0 ? Math.round((element.scrollLeft / available) * 100) : 100,
    );
  }
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    element.scrollLeft = 0;
    const update = () => {
      const available = element.scrollWidth - element.clientWidth;
      setProgress(
        available > 0 ? Math.round((element.scrollLeft / available) * 100) : 100,
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [language]);
  return (
    <>
      <div className={`table-scroll-progress${className ? ` ${className}-controls` : ""}`}>
        <span>{t(scrollLabel ?? "Horizontal scroll progress")}</span>
        <button
          type="button"
          className="table-scroll-step"
          aria-label={t("Previous column")}
          title={t("Previous column")}
          disabled={progress <= 0}
          onClick={() => moveByColumn(-1)}
        >
          <ChevronLeft size={13} />
        </button>
        <progress
          max={100}
          value={progress}
          aria-label={t(scrollLabel ?? "Horizontal scroll progress")}
        />
        <button
          type="button"
          className="table-scroll-step"
          aria-label={t("Next column")}
          title={t("Next column")}
          disabled={progress >= 100}
          onClick={() => moveByColumn(1)}
        >
          <ChevronRight size={13} />
        </button>
        <small>{progress}%</small>
      </div>
      <div
        className={`table-wrap history-table-wrap${className ? ` ${className}` : ""}`}
        ref={viewport}
        onScroll={() => {
          const element = viewport.current;
          if (!element) return;
          const available = element.scrollWidth - element.clientWidth;
          setProgress(
            available > 0
              ? Math.round((element.scrollLeft / available) * 100)
              : 100,
          );
        }}
      >
        {children}
      </div>
    </>
  );
}

function AgentFailure({ error, language }: { error: string; language: Language }) {
  const t = translator(language);
  return (
    <>
      <p>{t("AI analysis could not complete. Review the technical details and agent connection before retrying.")}</p>
      <p>{t("No offline result was substituted.")}</p>
      <details className="agent-technical-details">
        <summary>{t("Technical details")}</summary>
        <pre>{error}</pre>
      </details>
    </>
  );
}

function MiniAppSampleReportsButton({
  language,
  disabled,
  onClick,
}: {
  language: Language;
  disabled: boolean;
  onClick: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return;
    const label = translator(language)("Try sample reports");
    const button = SdkButton({
      children: label,
      ariaLabel: label,
      className: "secondary",
      disabled,
      testId: "sample-reports",
      onClick,
    });
    host.current.replaceChildren(button);
    return () => button.remove();
  }, [disabled, language, onClick]);
  return <div ref={host} />;
}

function App() {
  const detailViewport = useRef<HTMLElement>(null);
  const embeddedParent = useMemo(() => embeddedParentWindow(), []);
  const embedded = embeddedParent !== null;
  const [language, setLanguage] = useState<Language>(() => readInitialLanguage());
  const t = translator(language);
  const number = (n: number | null) => formatNumber(language, n);
  const money = (n: number | null) => formatMoney(language, n);
  const forecastModelLabel = (model: string | null | undefined) =>
    model === "family-blend"
      ? t("Equal-weight forecast family blend")
      : model === "ADIDA"
        ? t("ADIDA (diagnostic only)")
      : model === "IMAPA-K56"
        ? t("IMAPA (maximum aggregation 56 days)")
      : model
        ? t(model)
        : "—";
  const forecastStatusLabel = (status: string) =>
    status === "too-few-windows"
      ? t("Too few windows")
      : status === "insufficient-clean-history"
        ? t("Insufficient clean history")
        : t(status);
  const labels: Record<Action, string> = {
    buy: t("Buy"),
    transfer: t("Transfer"),
    wait: t("Wait"),
    "no-action": t("No action"),
  };
  useEffect(() => {
    document.documentElement.lang = language;
    document.title =
      language === "zh-CN"
        ? "Cellar · 订货工作台"
        : "Cellar · Ordering workspace";
    if (!embedded) {
      try {
        localStorage.setItem(languageKey, language);
      } catch {
        /* A blocked storage does not prevent switching. */
      }
    }
  }, [embedded, language]);
  useEffect(() => {
    if (!embedded) return;
    setLanguage(readInitialLanguage());
    return onLanguageChange(() => setLanguage(getLanguage()));
  }, [embedded]);
  const [token, setToken] = useState("");
  const [desktop, setDesktop] = useState(false);
  const [dataset, setDataset] = useState<Dataset | null>(null);
  const [historyStores, setHistoryStores] = useState<string[]>([]);
  const [historyAnalytics, setHistoryAnalytics] = useState<HistoryAnalytics>(() => analyzeDemandHistory([]));
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const stores = useMemo(
    () =>
      [...new Set([
        ...(dataset?.stocks.map((stock) => stock.store) ?? []),
        ...historyStores,
        ...(dataset?.calendar?.map((row) => row.store) ?? []),
      ])],
    [dataset, historyStores],
  );
  const [store, setStore] = useState<Store>("");
  const [settings, setSettings] = useState(defaults);
  const [backtestPeriod, setBacktestPeriod] = useState<7 | 365 | "auto">("auto");
  const [backtest, setBacktest] =
    useState<ForecastBacktestResponse | null>(null);
  const [backtestBusy, setBacktestBusy] = useState(false);
  const [backtestError, setBacktestError] = useState("");
  const [forecastSkuFilter, setForecastSkuFilter] = useState("");
  const [forecastPage, setForecastPage] = useState(0);
  const [globalBacktest, setGlobalBacktest] =
    useState<GlobalForecastBacktestResponse | null>(null);
  const [globalBacktestBusy, setGlobalBacktestBusy] = useState(false);
  const [globalBacktestError, setGlobalBacktestError] = useState("");
  const [calendarPlaceboJob, setCalendarPlaceboJob] = useState<CalendarPlaceboJob | null>(null);
  const [calendarPlaceboBusy, setCalendarPlaceboBusy] = useState(false);
  const [rows, setRows] = useState<Evidence[]>([]);
  const [list, setList] = useState<"regular" | "lto">("regular");
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [view, setView] = useState<"workspace" | "review">("workspace");
  const [panel, setPanel] = useState<"calculation" | "agent">("calculation");
  const [modal, setModal] = useState<
    "reports" | "rules" | "help" | "reset" | null
  >(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const [liveEnabled, setLiveEnabled] = useState(false);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [providerConnected, setProviderConnected] = useState(false);
  const [providerBusy, setProviderBusy] = useState(false);
  const [providerError, setProviderError] = useState("");
  const [allowUploadedReports, setAllowUploadedReports] = useState(false);
  const [diagnostic, setDiagnostic] = useState<DiagnosticJob | null>(null);
  const [calculationFailed, setCalculationFailed] = useState(false);
  const [mode] = useState<"live" | "offline">("live");
  const [question, setQuestion] = useState(
    t("Which products need attention first, and why?"),
  );
  useEffect(() => {
    if (!embedded) return;
    const prompt = "Which products need attention first, and why?";
    setQuestion((current) =>
      current === translator("en")(prompt) || current === translator("zh-CN")(prompt)
        ? translator(language)(prompt)
        : current,
    );
  }, [embedded, language]);
  const [agent, setAgent] = useState<AgentResult | null>(null);
  const [agentError, setAgentError] = useState("");
  const [scenario, setScenario] = useState(14);
  const [uploads, setUploads] = useState<
    { id: string; file: File; kind?: ReportKind; sheetKinds?: Record<number, ReportKind | undefined>; sheetMappings?: Record<number, { headerRow: number; columns: Record<string, number> }>; mappingConfirmed?: Record<number, boolean> }[]
  >([]);
  const [mappingProfiles, setMappingProfiles] = useState<MappingProfile[]>([]);
  const [mappingProfilesWarning, setMappingProfilesWarning] = useState(false);
  const [profileName, setProfileName] = useState("");
  const [inspection, setInspection] = useState<BundleInspection | null>(null);
  const [reviewedOcr, setReviewedOcr] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadSession, setUploadSession] = useState<{ id: string; key: string } | null>(null);
  const uploadSources = useRef(uploads);
  useEffect(() => { uploadSources.current = uploads; }, [uploads]);
  const uploadKey = uploads.map(({ id }) => id).join("|");
  useEffect(() => {
    if (!workspaceReady) { setMappingProfiles([]); setMappingProfilesWarning(false); return; }
    void api("mapping-profiles").then((response) => response.json()).then((result) => { setMappingProfiles(result.profiles ?? []); setMappingProfilesWarning(result.warning === true); }).catch(() => setMappingProfiles([]));
  }, [workspaceReady, token]);
  useEffect(() => {
    if (!stores.length) return;
    setStore((current) => (stores.includes(current) ? current : stores[0]));
  }, [stores]);
  const reportLabels: Record<ReportKind, string> = {
    reorder: t("Reorder report"),
    reference: t("Other-store reference"),
    current: t("Current prices"),
    future: t("Future / LTO prices"),
    history: t("Historical sales"),
    calendar: t("Store event calendar"),
    assortment: t("Store assortment snapshot"),
    inbound: t("Dated inbound receipts"),
  };
  const [action, setAction] = useState<Action>("buy");
  const [cases, setCases] = useState(0);
  const [donor, setDonor] = useState("");
  const [note, setNote] = useState("");
  const [page, setPage] = useState(0);
  async function api(path: string, body?: unknown) {
    const res = await fetch("/api/ordering/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Cellar-Token": token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json();
      if (String(data.error).startsWith("AI_PROVIDER_REQUIRED:")) {
        setProviderConnected(false);
        setLiveEnabled(false);
      } else if (String(data.error).startsWith("AGENT_KEY_REQUIRED:")) {
        setProviderConnected(false);
        setLiveEnabled(false);
        if (!desktop) {
          setWorkspaceReady(false);
          setDataset(null);
          setHistoryStores([]);
          setHistoryAnalytics(analyzeDemandHistory([]));
          setDecisions({});
          setRows([]);
          setCalendarPlaceboJob(null);
        }
      }
      throw new Error(data.error ?? "Request failed.");
    }
    return res;
  }
  async function runForecastBacktest() {
    setBacktestBusy(true);
    setBacktestError("");
    setForecastSkuFilter("");
    setForecastPage(0);
    try {
      const response = await api("forecast/backtest", {
        store,
        settings,
        seasonalPeriodDays: backtestPeriod,
      });
      setBacktest((await response.json()) as ForecastBacktestResponse);
    } catch (error) {
      setBacktestError(
        error instanceof Error ? error.message : "Forecast backtest failed.",
      );
    } finally {
      setBacktestBusy(false);
    }
  }
  async function runGlobalForecastBacktest() {
    setGlobalBacktestBusy(true);
    setGlobalBacktestError("");
    try {
      const response = await api("forecast/panel-backtest", { settings });
      setGlobalBacktest((await response.json()) as GlobalForecastBacktestResponse);
    } catch (error) {
      setGlobalBacktestError(
        error instanceof Error ? error.message : "The panel forecast experiment failed.",
      );
    } finally {
      setGlobalBacktestBusy(false);
    }
  }
  async function startCalendarPlacebo() {
    setCalendarPlaceboBusy(true);
    setGlobalBacktestError("");
    try {
      const response = await api("forecast/calendar-placebo/start", { settings });
      setCalendarPlaceboJob((await response.json()) as CalendarPlaceboJob);
    } catch (error) {
      setGlobalBacktestError(error instanceof Error ? error.message : "Could not start the calendar placebo experiment.");
    } finally {
      setCalendarPlaceboBusy(false);
    }
  }
  async function cancelCalendarPlacebo() {
    if (!calendarPlaceboJob) return;
    try {
      await api(`forecast/calendar-placebo/${calendarPlaceboJob.id}/cancel`, {});
      setCalendarPlaceboJob((current) => current ? { ...current, status: "cancelled", result: null } : current);
    } catch (error) {
      setGlobalBacktestError(error instanceof Error ? error.message : "Could not cancel the experiment.");
    }
  }
  useEffect(() => {
    if (!calendarPlaceboJob || !["queued", "running"].includes(calendarPlaceboJob.status)) return;
    let active = true;
    const timer = window.setInterval(() => {
      void api(`forecast/calendar-placebo/${calendarPlaceboJob.id}`).then((response) => response.json()).then((job: CalendarPlaceboJob) => {
        if (active) setCalendarPlaceboJob(job);
      }).catch((error: unknown) => {
        if (active) setGlobalBacktestError(error instanceof Error ? error.message : "Could not read experiment status.");
      });
    }, 1200);
    return () => { active = false; window.clearInterval(timer); };
  }, [calendarPlaceboJob?.id, calendarPlaceboJob?.status]);
  useEffect(() => {
    if (!uploads.length) {
      setInspection(null);
      setInspecting(false);
      return;
    }
    if (!token || !uploadKey) return;
    let cancelled = false;
    const controller = new AbortController();
    let createdSessionId: string | null = null;
    async function uploadSessionFiles() {
      try {
        const sources = uploadSources.current;
        const safeUploads = sources
          .filter(({ file }) => {
            const maxBytes = /\.(csv|tsv)$/i.test(file.name)
              ? MAX_TEXT_REPORT_BYTES
              : /\.xlsx$/i.test(file.name) ? MAX_HISTORY_XLSX_BYTES
              : MAX_OTHER_REPORT_BYTES;
            const problem =
              file.size > maxBytes
                ? "CSV/TSV files may be up to 150 MB; XLSX files may be up to 150 MB only for single-sheet dated sales history; other reports are limited to 5 MB."
                : file.name.length > 120
                  ? "File name exceeds 120 characters. Rename this file and try again."
                  : null;
            return !problem;
          });
        const files = safeUploads.map(({ file }) => ({ name: file.name, size: file.size }));
        let sessionId: string | null = null;
        if (files.length) {
          const createResponse = await fetch("/api/ordering/import/session", {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json", "X-Cellar-Token": token },
            body: JSON.stringify({ files }),
          });
          const created = await createResponse.json();
          if (!createResponse.ok) throw new Error(created.error ?? "Request failed.");
          sessionId = String(created.sessionId ?? "");
          if (!sessionId) throw new Error("Could not create an upload session.");
          createdSessionId = sessionId;
          if (cancelled) {
            void fetch(`/api/ordering/import/session/${encodeURIComponent(sessionId)}`, {
              method: "DELETE",
              headers: { "X-Cellar-Token": token },
            }).catch(() => undefined);
            return;
          }
          for (let index = 0; index < safeUploads.length; index += 1) {
            const file = safeUploads[index].file;
            const chunkSize = 1_048_576;
            const chunkCount = Math.max(1, Math.ceil(file.size / chunkSize));
            for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
              const start = chunkIndex * chunkSize;
              const chunk = file.slice(start, Math.min(file.size, start + chunkSize));
              const response = await fetch(`/api/ordering/import/session/${encodeURIComponent(sessionId)}/files/${index}/chunks/${chunkIndex}`, {
                method: "PUT",
                signal: controller.signal,
                headers: { "Content-Type": "application/octet-stream", "X-Cellar-Token": token },
                body: await chunk.arrayBuffer(),
              });
              const body = response.headers.get("content-type")?.includes("application/json")
                ? await response.json()
                : {};
              if (!response.ok) throw new Error(body.error ?? "Could not upload this report.");
            }
          }
          if (!cancelled) setUploadSession({ id: sessionId, key: uploadKey });
        } else if (!cancelled) {
          setUploadSession({ id: "", key: uploadKey });
        }
      } catch (error) {
        if (!cancelled)
          setError(error instanceof Error ? error.message : "Request failed.");
      } finally {
        if (!cancelled) setInspecting(false);
      }
    }
    setInspecting(true);
    void uploadSessionFiles().finally(() => {
      if (!cancelled) setInspecting(false);
    });
    return () => {
      cancelled = true;
      controller.abort();
      if (createdSessionId) {
        void fetch(`/api/ordering/import/session/${encodeURIComponent(createdSessionId)}`, {
          method: "DELETE",
          headers: { "X-Cellar-Token": token },
        }).catch(() => undefined);
      }
    };
  }, [uploadKey, token]);
  useEffect(() => {
    if (!uploads.length || !uploadSession || uploadSession.key !== uploadKey) {
      if (!uploads.length) setInspection(null);
      return;
    }
    const activeUploadSession = uploadSession;
    let cancelled = false;
    const controller = new AbortController();
    const localErrors = new Map<number, string>();
    const safeUploads = uploads
      .map((upload, index) => ({ ...upload, index }))
      .filter(({ file, index }) => {
        const maxBytes = /\.(csv|tsv)$/i.test(file.name)
          ? MAX_TEXT_REPORT_BYTES
          : /\.xlsx$/i.test(file.name) ? MAX_HISTORY_XLSX_BYTES
          : MAX_OTHER_REPORT_BYTES;
        const problem = file.size > maxBytes
          ? "CSV/TSV files may be up to 150 MB; XLSX files may be up to 150 MB only for single-sheet dated sales history; other reports are limited to 5 MB."
          : file.name.length > 120
            ? "File name exceeds 120 characters. Rename this file and try again."
            : null;
        if (problem) localErrors.set(index, problem);
        return !problem;
      });
    setInspecting(true);
    async function inspect() {
      try {
        let result: BundleInspection = { files: [], missing: requiredReportKinds, canImport: false };
        if (safeUploads.length && activeUploadSession.id) {
          const response = await fetch(`/api/ordering/import/session/${encodeURIComponent(activeUploadSession.id)}/inspect`, {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json", "X-Cellar-Token": token },
            body: JSON.stringify({ files: safeUploads.map(({ file, kind, sheetKinds, sheetMappings }) => ({ name: file.name, kind, sheetKinds, sheetMappings })) }),
          });
          const body = await response.json();
          if (!response.ok) throw new Error(body.error ?? "Request failed.");
          result = body;
        }
        const checked = new Map<number, FileInspection[]>();
        for (const file of result.files) {
          const originalIndex = safeUploads[file.index].index;
          checked.set(originalIndex, [...(checked.get(originalIndex) ?? []), { ...file, index: originalIndex }]);
        }
        result.files = uploads.flatMap(({ file, kind }, index): FileInspection[] =>
          checked.get(index) ?? [{
            index, name: file.name, kind: kind ?? null, status: "invalid", ocr: false,
            candidates: [], rows: 0, warnings: [], reason: "",
            error: localErrors.get(index) ?? "Could not read this report.",
          }],
        );
        result.canImport = result.files.every((file) => file.status === "valid");
        if (!cancelled) setInspection(result);
      } catch (error) {
        if (!cancelled) setError(error instanceof Error ? error.message : "Request failed.");
      } finally {
        if (!cancelled) setInspecting(false);
      }
    }
    void inspect();
    return () => { cancelled = true; controller.abort(); };
  }, [uploads, uploadSession, uploadKey, token]);
  function changeUploads(next: typeof uploads) {
    setInspection(null);
    setReviewedOcr(false);
    setError("");
    if (next.map(({ id }) => id).join("|") !== uploadKey) setUploadSession(null);
    setUploads(next);
  }
  function dismissModal() {
    setModal(null);
  }
  function addReports(files: File[]) {
    const next = [
      ...uploads,
      ...files.map((file) => ({ id: crypto.randomUUID(), file })),
    ];
    if (next.length > 20) {
      setError("Choose between one and twenty reports.");
      return;
    }
    if (next.reduce((sum, upload) => sum + upload.file.size, 0) > MAX_REPORT_BUNDLE_BYTES) {
      setError("The report bundle exceeds the 160 MB total limit.");
      return;
    }
    changeUploads(next);
  }
  async function trySampleReports() {
    const names = [
      "SYNTHETIC_Reorder_Riverbend.csv",
      "SYNTHETIC_Other_Stores.csv",
      "SYNTHETIC_Current_Prices.csv",
      "SYNTHETIC_Future_Prices.csv",
    ];
    try {
      const sources = await Promise.all(names.map(async (name) => {
        const response = await fetch(`/ordering/sample-reports/${name}`);
        if (!response.ok) throw new Error(`Could not load sample report ${name}.`);
        return { name, source: await response.text() };
      }));
      // Shift from the inventory snapshot. Future promotion dates must stay in the future.
      const anchor = sources[0].source.match(/\b20\d{2}-\d{2}-\d{2}\b/)?.[0];
      if (!anchor) throw new Error("Sample inventory has no snapshot date.");
      const shift = Math.floor((Date.now() - Date.parse(anchor)) / 86_400_000);
      const samples = sources.map(({ name, source }) => {
        const redated = source.replace(/\b(20\d{2}-\d{2}-\d{2})\b/g, (date) => new Date(Date.parse(`${date}T00:00:00Z`) + shift * 86_400_000).toISOString().slice(0, 10));
        return new File([redated], name, { type: "text/csv" });
      });
      addReports(samples);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load sample reports.");
    }
  }
  useEffect(() => {
    fetch("/api/ordering/state")
      .then((r) => r.json())
      .then((s) => {
        setToken(s.token);
        setDesktop(s.desktop === true);
        if (!embedded && s.desktop && ["en", "zh-CN"].includes(s.language)) {
          setLanguage(s.language);
          setQuestion((current) => {
            const prompt = "Which products need attention first, and why?";
            return current === translator("en")(prompt) || current === translator("zh-CN")(prompt)
              ? translator(s.language)(prompt)
              : current;
          });
        }
        setDataset(s.dataset);
        setHistoryAnalytics(s.historyAnalytics ?? analyzeDemandHistory([]));
        setHistoryStores(s.historyStores ?? []);
        setDecisions(s.decisions);
        setLiveEnabled(s.liveEnabled === true);
        setProviderConnected(s.providerConnected === true);
        setWorkspaceReady(s.workspaceReady === true);
        setAllowUploadedReports(s.allowUploadedReports === true);
      })
      .catch(() =>
        setError("Cannot reach the local server. Check the run instructions."),
      );
  }, [embedded]);
  useEffect(() => {
    if (
      !token ||
      !workspaceReady ||
      !store ||
      !dataset?.stocks.some((stock) => stock.store === store)
    )
      return;
    let stale = false;
    fetch("/api/ordering/calculate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cellar-Token": token },
      body: JSON.stringify({ store, settings }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error("Calculation failed.");
        return r.json();
      })
      .then((s) => {
        if (!stale) {
          setRows(s.rows);
          setCalculationFailed(false);
          setError((current) =>
            current === "Calculation failed." ? "" : current,
          );
        }
      })
      .catch((e) => {
        if (!stale) {
          setError(e.message);
          setRows([]);
          setCalculationFailed(true);
        }
      });
    return () => {
      stale = true;
    };
  }, [dataset, store, settings, token, workspaceReady]);
  const issueFingerprint = rows
    .filter((row) => row.store === store && row.list === list && row.blocked)
    .map((row) => row.id)
    .join(",");
  useEffect(() => {
    setDiagnostic(null);
  }, [dataset, store, settings, list]);
  useEffect(() => {
    if (!diagnostic?.id || !["queued", "running"].includes(diagnostic.status))
      return;
    const controller = new AbortController();
    let timer: number;
    const jobId = diagnostic.id;
    async function poll() {
      try {
        const response = await fetch(
          `/api/ordering/diagnostics/${encodeURIComponent(jobId)}`,
          { signal: controller.signal },
        );
        const body = await response.json();
        if (!response.ok)
          throw new Error(body.error ?? "AI service diagnosis failed.");
        if (controller.signal.aborted) return;
        setDiagnostic(body);
        if (["queued", "running"].includes(body.status))
          timer = window.setTimeout(poll, 1000);
      } catch (error) {
        if (!controller.signal.aborted)
          setDiagnostic((previous) =>
            previous?.id === jobId
              ? {
                  ...previous,
                  status: "failed",
                  error:
                    error instanceof Error
                      ? error.message
                      : "AI service diagnosis failed.",
                }
              : previous,
          );
      }
    }
    timer = window.setTimeout(poll, 1000);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [diagnostic?.id, diagnostic?.status]);
  async function startDiagnostic(retry = false) {
    if (!providerConnected || !liveEnabled) {
      setError("AI_PROVIDER_REQUIRED: connect a verified AI service before requesting AI analysis.");
      return;
    }
    if (dataset && !dataset.synthetic && !allowUploadedReports) {
      setError("DATA_APPROVAL_REQUIRED: allow uploaded report analysis in the agent permissions before using these records with live AI service.");
      return;
    }
    try {
      setDiagnostic(
        await (
          await api("diagnostics", {
            store,
            settings,
            list,
            language,
            retry,
          })
        ).json(),
      );
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "AI service diagnosis failed.",
      );
    }
  }
  async function retryDiagnostic() {
    await startDiagnostic(true);
  }
  async function connectProvider() {
    setProviderBusy(true);
    setProviderError("");
    try {
      const catalog = await (
        await api("agent/provider/models", {})
      ).json();
      if (!Array.isArray(catalog.models) || catalog.models.length === 0)
        throw new Error("AI_SERVICE_CONFIG: no accessible models were returned.");
      const response = await (
        await api("agent/provider", {
          provider: "badlands",
          model: "@preset/auto",
        })
      ).json();
      setLiveEnabled(response.liveEnabled === true);
      setProviderConnected(response.providerConnected === true);
      const state = await (await api("state")).json();
      setWorkspaceReady(state.workspaceReady === true);
      setProviderConnected(state.providerConnected === true);
      setLiveEnabled(state.liveEnabled === true);
      setDataset(state.dataset);
      setHistoryAnalytics(state.historyAnalytics ?? analyzeDemandHistory([]));
      setHistoryStores(state.historyStores ?? []);
      setDecisions(state.decisions);
      setAgent(null);
      setAgentError("");
      setDiagnostic(null);
    } catch (error) {
      setProviderError(
        error instanceof Error ? error.message : "Request failed.",
      );
    } finally {
      setProviderBusy(false);
    }
  }
  async function setReportPermission(allow: boolean) {
    await task(async () => {
      const response = await (
        await api("agent/permissions", { allowUploadedReports: allow })
      ).json();
      setAllowUploadedReports(response.allowUploadedReports);
    });
  }
  async function disconnectAgent() {
    await task(async () => {
      await api("agent/provider/disconnect", {});
      setLiveEnabled(false);
      setProviderConnected(false);
      if (!desktop) {
        setWorkspaceReady(false);
        setDataset(null);
        setHistoryStores([]);
        setHistoryAnalytics(analyzeDemandHistory([]));
        setDecisions({});
        setRows([]);
      }
      setDiagnostic(null);
      setAgent(null);
      setProviderError("");
    });
  }
  const visible = useMemo(
    () =>
      rows
        .filter(
          (r) =>
            r.list === list &&
            (view !== "review" || decisions[r.id]) &&
            (filter === "all" ||
              (filter === "blocked" && r.blocked) ||
              (view === "review" ? decisions[r.id]?.action : r.action) === filter) &&
            (r.name + " " + r.sku).toLowerCase().includes(search.toLowerCase()),
        )
        .sort(
          (a, b) =>
            Number(b.blocked) - Number(a.blocked) ||
            (b.shortage ?? 0) - (a.shortage ?? 0),
        ),
    [rows, list, search, filter, view, decisions],
  );
  useEffect(() => {
    setPage(0);
  }, [list, search, filter, view, store, dataset]);
  const pageCount = Math.max(1, Math.ceil(visible.length / 50));
  const activePage = Math.min(page, pageCount - 1);
  const pageRows = visible.slice(activePage * 50, activePage * 50 + 50);
  const row = visible.find((r) => r.id === selected) ?? pageRows[0];
  useEffect(() => {
    if (!embedded) return;
    return lile.onBack(() => {
      if (modal) {
        dismissModal();
        return true;
      }
      if (view === "review") {
        setView("workspace");
        return true;
      }
      if (panel === "agent") {
        setPanel("calculation");
        return true;
      }
      if (selected) {
        setSelected("");
        return true;
      }
      return false;
    });
  }, [embedded, modal, view, panel, selected]);
  useEffect(() => {
    if (!embedded) return;
    return lile.onBeforeClose(() => {
      if (!row) return true;
      const saved = decisions[row.id];
      const initialAction = saved?.action ?? row.action;
      const initialCases = saved?.cases ??
        (row.action === "wait" || row.action === "no-action" ? 0 : (row.cases ?? 0));
      const initialDonor = saved?.donor ??
        row.donors.find((candidate) => (candidate.cases ?? 0) >= (row.cases ?? 1))?.store ?? "";
      const initialNote = saved?.note ?? "";
      const dirty = action !== initialAction || cases !== initialCases ||
        donor !== initialDonor || note !== initialNote;
      return !dirty || window.confirm(t("You have unsaved changes to this draft decision. Close this mini app anyway?"));
    });
  }, [embedded, row, decisions, action, cases, donor, note, t]);
  useEffect(() => {
    detailViewport.current?.scrollTo({ top: 0 });
  }, [row?.id, view, panel]);
  useEffect(() => {
    if (!row) return;
    const saved = decisions[row.id];
    setAction(saved?.action ?? row.action);
    setCases(
      saved?.cases ??
        (row.action === "wait" || row.action === "no-action"
          ? 0
          : (row.cases ?? 0)),
    );
    setDonor(
      saved?.donor ??
        row.donors.find((d) => (d.cases ?? 0) >= (row.cases ?? 1))?.store ??
        "",
    );
    setNote(saved?.note ?? "");
  }, [row, decisions]);
  useEffect(() => {
    setAgent(null);
    setAgentError("");
  }, [store, dataset, list]);
  useEffect(() => {
    setBacktest(null);
    setBacktestError("");
    setGlobalBacktest(null);
    setGlobalBacktestError("");
  }, [store, dataset, settings.coverage, settings.lead, backtestPeriod]);
  useEffect(() => {
    if (!modal) return;
    const before = document.activeElement as HTMLElement | null;
    const handle = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismissModal();
      if (e.key === "Tab") {
        const els = Array.from(
          document.querySelectorAll<HTMLElement>(
            ".modal button,.modal input,.modal select,.modal a",
          ),
        );
        if (!els.length) return;
        const first = els[0],
          last = els[els.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.querySelector<HTMLElement>(".modal button")?.focus();
    document.addEventListener("keydown", handle);
    return () => {
      document.removeEventListener("keydown", handle);
      before?.focus();
    };
  }, [modal]);
  async function task(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed.");
    } finally {
      setBusy(false);
    }
  }
  async function importReports() {
    const needsOcrReview = inspection?.files.some((file) => file.ocr) ?? false;
    if (!inspection?.canImport || inspecting || (needsOcrReview && !reviewedOcr)) return;
    await task(async () => {
      if (!uploadSession || uploadSession.key !== uploadKey) throw new Error("Upload session expired. Please select the reports again.");
      const files = uploads.map(({ file, kind, sheetKinds, sheetMappings }) => ({
        name: file.name,
        kind,
        sheetKinds,
        sheetMappings,
      }));
      const s = await (await api(`import/session/${encodeURIComponent(uploadSession.id)}/import`, {
        files,
        confirmOcrReview: reviewedOcr,
      })).json();
      setDataset(s.dataset);
      setHistoryAnalytics(s.historyAnalytics ?? analyzeDemandHistory([]));
      setHistoryStores(s.historyStores ?? []);
      setDecisions(s.decisions);
      changeUploads([]);
      setModal(null);
      setView("workspace");
      setNotice(
        "Reports validated and imported. Previous draft decisions were cleared.",
      );
    });
  }
  async function saveDecision() {
    if (!row) return;
    await task(async () => {
      const s = await (
        await api("decision", {
          store,
          settings,
          id: row.id,
          decision: {
            action,
            cases,
            donor: action === "transfer" ? donor : "",
            note,
          },
        })
      ).json();
      setDecisions(s.decisions);
      setNotice(
        `Draft saved for ${row.sku}. Nothing has been sent to a supplier.`,
      );
    });
  }
  async function exportDraft() {
    await task(async () => {
      const res = await api("export", { store, settings });
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `DRAFT_${store.replaceAll(" ", "_")}_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice("Reviewed draft exported as CSV. No supplier submission.");
    });
  }
  async function generateOrderReport() {
    const report = await (await api("report", { store, settings })).json();
    if (!Array.isArray(report.rows) || report.rows.length === 0)
      throw new Error(t("Review at least one decision before generating an order report."));
    postToHost({ type: "lile:order-report", report });
    setNotice(t("Order report sent to the host for saving."));
  }
  async function analyze() {
    setAgentBusy(true);
    setAgentError("");
    try {
      const scenarioSettings = { ...settings, coverage: scenario };
      setSettings(scenarioSettings);
      const s = await (
        await api("agent", {
          store,
          settings: scenarioSettings,
          list,
          mode,
          language,
          question,
          threadId: mode === "live" ? (agent?.threadId ?? null) : null,
        })
      ).json();
      setAgent(s);
    } catch (e) {
      setAgentError(e instanceof Error ? e.message : "Agent request failed.");
    } finally {
      setAgentBusy(false);
    }
  }
  const regular = rows.filter((r) => r.list === "regular"),
    lto = rows.filter((r) => r.list === "lto");
  const reviewed = rows.filter((r) => decisions[r.id]);
  const priorWorkspaceReady = useRef(false);
  useEffect(() => {
    if (workspaceReady && token) {
      priorWorkspaceReady.current = true;
      postToHost({ type: "lile:draft-count", count: Object.keys(decisions).length });
    } else if (priorWorkspaceReady.current) {
      priorWorkspaceReady.current = false;
      postToHost({ type: "lile:draft-count", count: 0 });
    }
  }, [decisions, workspaceReady, token]);
  const draftCost = reviewed.reduce(
    (sum, r) =>
      sum +
      (decisions[r.id].action === "buy"
        ? decisions[r.id].cases * (r.stock.casePack ?? 0) * (r.price ?? 0)
        : 0),
    0,
  );
  const blocked = rows.filter((r) => r.blocked).length;
  const displayedAnswer =
    agent?.mode === "offline"
      ? (agent.canonicalAnswer ?? agent.answer)
      : agent?.answer;
  const providerForm = (
    <>
      <p>
        {t(
          desktop
            ? "Connect an AI service to use optional AI analysis. Usage may be charged."
            : "Connect an AI service to continue. Usage may be charged.",
        )}
      </p>
      <p className="muted">
        {t(
          desktop
            ? "Reports, calculations, reviewed drafts and exports work locally while AI is disconnected."
            : "Your existing AI service connection is checked before the ordering workspace opens.",
        )}
      </p>
      <button
        className="primary connect-provider"
        disabled={providerBusy || agentBusy || !token}
        onClick={() => void connectProvider()}
      >
        {providerBusy ? t("Verifying AI service…") : t("Verify and connect the AI service")}
      </button>
      {providerBusy && <p role="status">{t("Checking the approved model catalog…")}</p>}
      {providerError && (
        <p role="alert">{translateError(language, providerError)}</p>
      )}
    </>
  );
  if (!workspaceReady)
    return (
      <div className={embedded ? "setup-shell embedded-setup" : "setup-shell"}>
        {!embedded && <header className="setup-header">
          <div className="setup-brand">
            <span className="brand-icon">
              <Wine size={24} />
            </span>
            <strong>Cellar</strong>
          </div>
          {!embedded && <label className="language-control">
            <span>语言 / Language</span>
            <select
              aria-label="Language / 语言"
              value={language}
              onChange={(event) => {
                const next = event.target.value as Language;
                setLanguage(next);
                setQuestion((current) => {
                  const prompt = "Which products need attention first, and why?";
                  return current === translator("en")(prompt) || current === translator("zh-CN")(prompt)
                    ? translator(next)(prompt)
                    : current;
                });
                if (!embedded && desktop && token)
                  void api("preferences", { language: next }).catch(() =>
                    setError(
                      "Language preference could not be saved. Try again.",
                    ),
                  );
              }}
            >
              <option value="en">English</option>
              <option value="zh-CN">简体中文</option>
            </select>
          </label>}
        </header>}
        <main className="setup-card" aria-labelledby="setup-title">
          <span className="setup-step">
            {t(desktop ? "Local workspace" : "Required setup")}
          </span>
          <h1 id="setup-title">
            {t(desktop ? "Starting your local workspace" : "Connect your AI service")}
          </h1>
          <p className="setup-intro">
            {t(
              desktop
                ? "Ordering opens reports and drafts on this computer. AI connection is optional."
                : "Verify the approved AI service connection before opening reports, calculating suggestions or exporting drafts.",
            )}
          </p>
          {!desktop && <div className="provider-settings">{providerForm}</div>}
          {!desktop && <>
            <p className="setup-footnote">
              {t("Your reports and drafts stay on this computer. Reconnect after closing the app; your key is not saved.")}
            </p>
            <p className="setup-consent">
              {t("Connection does not grant report analysis permission or place orders.")}
            </p>
          </>}
          {!token && !error && (
            <p role="status">{t("Starting local workspace…")}</p>
          )}
          {error && <p role="alert">{translateError(language, error)}</p>}
        </main>
      </div>
    );
  const forecastPageSize = 50;
  const normalizedForecastSkuFilter = forecastSkuFilter.trim().toLocaleLowerCase();
  const filteredForecastResults = (backtest?.results ?? []).filter((result) =>
    result.sku.toLocaleLowerCase().includes(normalizedForecastSkuFilter),
  );
  const filteredForecastPlans = (backtest?.orderPlans ?? []).filter((plan) =>
    plan.sku.toLocaleLowerCase().includes(normalizedForecastSkuFilter),
  );
  const forecastPageCount = Math.max(1, Math.ceil(filteredForecastResults.length / forecastPageSize));
  const visibleForecastResults = filteredForecastResults.slice(
    forecastPage * forecastPageSize,
    (forecastPage + 1) * forecastPageSize,
  );
  const visibleForecastPlans = filteredForecastPlans.slice(
    forecastPage * forecastPageSize,
    (forecastPage + 1) * forecastPageSize,
  );
  return (
    <div className={embedded ? "app embedded" : "app"}>
      {embedded ? (
        <nav className="embedded-toolbar" aria-label={t("Main navigation")}>
          <button
            className={view === "workspace" ? "nav active" : "nav"}
            onClick={() => setView("workspace")}
          >
            <ClipboardList size={16} />{t("Order workspace")}
          </button>
          <button className="nav" onClick={() => setModal("reports")}>
            <FileSpreadsheet size={16} />{t("Reports & data")}
            <span className="nav-count">{dataset?.sources.length ?? 0}</span>
          </button>
          <button
            className={view === "review" ? "nav active" : "nav"}
            onClick={() => setView("review")}
          >
            <Check size={16} />{t("Reviewed draft")}
            <span className="nav-count">{reviewed.length}</span>
          </button>
          <button className="nav" onClick={() => setModal("rules")}>
            <SlidersHorizontal size={16} />{t("Ordering rules")}
          </button>
          {dataset && stores.length > 0 && <label className="embedded-store">
            <Building2 size={15} />
            <select aria-label={t("Selected store")} value={store} onChange={(e) => setStore(e.target.value as typeof store)}>
              {stores.map((s) => <option key={s}>{s}</option>)}
            </select>
            <ChevronDown size={13} />
          </label>}
          <button className="nav embedded-help" aria-label={t("Pilot guide")} title={t("Pilot guide")} onClick={() => setModal("help")}>
            <CircleHelp size={17} />
          </button>
        </nav>
      ) : (
      <aside className="sidebar">
        <a className="brand" href="#" onClick={(e) => e.preventDefault()}>
          <span className="brand-icon">
            <Wine size={24} />
          </span>
          <span>
            cellar<span className="brand-dot">.</span>
          </span>
        </a>
        <div className="pilot-tag">
          {t("ORDERING PILOT ")}
          <span>01</span>
        </div>
        <nav aria-label={t("Main navigation")}>
          <button
            className={view === "workspace" ? "nav active" : "nav"}
            onClick={() => setView("workspace")}
          >
            <ClipboardList size={19} />
            {t(" Order workspace")} <span className="nav-dot" />
          </button>
          <button className="nav" onClick={() => setModal("reports")}>
            <FileSpreadsheet size={19} />
            {t(" Reports & data")}{" "}
            <span className="nav-count">{dataset?.sources.length ?? 0}</span>
          </button>
          <button
            className={view === "review" ? "nav active" : "nav"}
            onClick={() => setView("review")}
          >
            <Check size={19} />
            {t(" Reviewed draft")}{" "}
            <span className="nav-count">{reviewed.length}</span>
          </button>
          <button className="nav" onClick={() => setModal("rules")}>
            <SlidersHorizontal size={19} />
            {t(" Ordering rules")}
          </button>
        </nav>
        <div className="store-context">
          <div className="eyebrow">{t("YOUR STORE GROUP")}</div>
          {stores.map((s, i) => (
            <button
              className={s === store ? "context-store chosen" : "context-store"}
              key={s}
              onClick={() => setStore(s)}
            >
              <span className="store-avatar">{i + 1}</span>
              <span>
                {s}
                <small>
                  {i === 0 ? t("Primary store") : t("Additional store")}
                </small>
              </span>
              {s === store && <Check size={15} />}
            </button>
          ))}
          <p>
            {t("Stores in current reports:")} {stores.length}
          </p>
        </div>
        <div className="sidebar-bottom">
          <div className="agent-badge">
            <Sparkles size={18} />
            <span>
              {t("AI service")}
              <small>{t("Evidence-led recommendations")}</small>
            </span>
          </div>
          <button className="nav" onClick={() => setModal("help")}>
            <CircleHelp size={18} />
            {t(" Pilot guide")}
          </button>
          <div className="profile">
            <span>SL</span>
            <div>
              {t("Store ordering lead")}
              <small>{t("Local private workspace")}</small>
            </div>
          </div>
        </div>
      </aside>
      )}
      <main>
        {!embedded && <header className="topbar">
          <div>
            <Building2 size={16} />
            <select
              aria-label={t("Selected store")}
              value={store}
              onChange={(e) => setStore(e.target.value as typeof store)}
            >
              {stores.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <ChevronDown size={14} />
            <span className="top-divider" />
            <span className="top-muted">{t("Order workspace")}</span>
          </div>
          <div className="top-actions">
            {!embedded && <label className="language-control">
              <span>语言 / Language</span>
              <select
                aria-label="Language / 语言"
                value={language}
                onChange={(e) => {
                  const next = e.target.value as Language;
                  const preset =
                    "Which products need attention first, and why?";
                  if (
                    question === translator("en")(preset) ||
                    question === translator("zh-CN")(preset)
                  )
                    setQuestion(translator(next)(preset));
                  setLanguage(next);
                  if (!embedded && desktop)
                    void api("preferences", { language: next }).catch(() =>
                      setError(
                        "Language preference could not be saved. Try again.",
                      ),
                    );
                }}
              >
                <option value="en">English</option>
                <option value="zh-CN">简体中文</option>
              </select>
            </label>}
            <div className="local-chip">
              <span />
              {t(" Local pilot")}
            </div>
          </div>
        </header>}
        <div className="content">
          {!embedded && <div className="page-heading">
            <div>
              <div className="eyebrow">{t("A CLEARER WAY TO ORDER")}</div>
              <h1>
                {view === "review"
                  ? t("Your reviewed draft.")
                  : t("Make the next order count.")}
              </h1>
              <p>
                {view === "review"
                  ? t(
                      "Human-reviewed decisions, ready for a final check and export.",
                    )
                  : t(
                      "Replenish with confidence. Compare offers. Keep every decision explainable.",
                    )}
              </p>
            </div>
            <button className="secondary" onClick={() => setModal("reports")}>
              <Upload size={16} />
              {t(" Upload reports")}
            </button>
          </div>}
          {error && (
            <div role="alert" className="alert error">
              <AlertTriangle size={18} />
              <span>{translateError(language, error)}</span>
              <button
                aria-label={t("Dismiss error")}
                onClick={() => setError("")}
              >
                <X size={16} />
              </button>
            </div>
          )}
          {notice && (
            <div role="status" className="alert success">
              <Check size={18} />
              <span>{t(notice)}</span>
              <button
                aria-label={t("Dismiss notice")}
                onClick={() => setNotice("")}
              >
                <X size={16} />
              </button>
            </div>
          )}
          {!dataset ? (
            <section className="empty-hero">
              {embedded ? <FileSpreadsheet size={34} color="#0a84ff" /> : <div className="empty-art">
                <Wine size={58} />
                <span />
                <Package size={36} />
              </div>}
              {!embedded && <div className="eyebrow">{t("YOUR NEXT ORDER STARTS HERE")}</div>}
              {embedded ? <h2>{t("Upload reports")}</h2> : <h2>
                {t("Bring your reports.")}
                <br />
                {t("Leave the busywork.")}
              </h2>}
              <p>
                {t(
                  "One workspace for inventory, sales, price changes and the stock sitting at your other stores.",
                )}
              </p>
              <div className="empty-buttons">
                <button
                  className="primary"
                  onClick={() => setModal("reports")}
                >
                  <Upload size={16} />
                  {t(" Upload my reports")}
                </button>
              </div>
              {!providerConnected && <section className="provider-settings optional-ai-setup">
                <h3>{t("Optional AI analysis")}</h3>
                {providerForm}
                <p className="muted">
                  {t("Connecting does not grant permission to send uploaded reports for analysis.")}
                </p>
              </section>}
              {!embedded && <div className="empty-features">
                <span>
                  <FileSpreadsheet />
                  {t(" Flexible report headers")}
                </span>
                <span>
                  <ArrowLeftRight />
                  {t(" Donor reserve checks")}
                </span>
                <span>
                  <Sparkles />
                  {t(" AI service analysis workspace")}
                </span>
              </div>}
            </section>
          ) : (
            <>
              <section className="daily-brief">
                <div className="brief-symbol">
                  <Package size={27} />
                </div>
                <div>
                  <div className="eyebrow">
                    {dataset.synthetic
                      ? t("SYNTHETIC DATA · DEMONSTRATION")
                      : t("UPLOADED REPORTS · LOCAL DATA")}
                  </div>
                  <h2>
                    {store}
                    {t(", at a glance.")}
                  </h2>
                  <p>
                    {regular.length}
                    {t(" products in context.")}{" "}
                    {blocked
                      ? t(`${blocked} calculation rows need a data check.`)
                      : t("Reports are ready for review.")}{" "}
                    {t("You make the final call.")}
                  </p>
                </div>
                <button
                  className="brief-link"
                  onClick={() => {
                    setPanel("agent");
                    document.getElementById("detail-panel")?.scrollIntoView({
                      behavior: "smooth",
                      block: "nearest",
                    });
                  }}
                >
                  {t("Ask AI ")}
                  <ArrowUpRight size={18} />
                </button>
              </section>
              {!diagnostic && (issueFingerprint || calculationFailed) && (
                <section className="automatic-diagnostic disabled" aria-label={t("AI data diagnosis")}>
                  <div className="diagnostic-heading">
                    <Sparkles size={18} />
                    <strong>{t("Data checks need attention")}</strong>
                    <small>{store} · {t(list === "regular" ? "Regular replenishment" : "LTO offers")}</small>
                  </div>
                  <p>{t("AI diagnosis runs only after you request it.")}</p>
                  <button
                    className="secondary"
                    disabled={!providerConnected || (!!dataset && !dataset.synthetic && !allowUploadedReports)}
                    onClick={() => void startDiagnostic()}
                  >
                    {t("Run AI diagnosis")}
                  </button>
                  {!providerConnected && (
                    <button className="secondary" onClick={() => setPanel("agent")}>
                      {t("Connect AI service")}
                    </button>
                  )}
                  {providerConnected && dataset && !dataset.synthetic && !allowUploadedReports && (
                    <button className="secondary" onClick={() => setPanel("agent")}>
                      {t("Review agent permissions")}
                    </button>
                  )}
                </section>
              )}
              {diagnostic && diagnostic.status !== "not-needed" && (
                <section
                  className={`automatic-diagnostic ${diagnostic.status}`}
                  aria-label={t("AI data diagnosis")}
                >
                  <div className="diagnostic-heading">
                    {["queued", "running"].includes(diagnostic.status) ? (
                      <LoaderCircle size={18} className="spin" />
                    ) : (
                      <Sparkles size={18} />
                    )}
                    <strong>
                      {t(
                        diagnostic.status === "completed"
                          ? "AI service diagnosis complete"
                          : diagnostic.status === "running"
                            ? "AI service is checking data issues"
                            : diagnostic.status === "queued"
                              ? "AI service diagnosis queued"
                              : diagnostic.status === "disabled"
                                ? "Agent permission needed"
                                : "AI service diagnosis could not complete",
                      )}
                    </strong>
                    <small>
                      {diagnostic.store} ·{" "}
                      {t(
                        diagnostic.list === "regular"
                          ? "Regular replenishment"
                          : "LTO offers",
                      )}
                    </small>
                  </div>
                  {diagnostic.toolCalls.length > 0 && (
                    <p className="diagnostic-tools">
                      {[...new Set(diagnostic.toolCalls)]
                        .map((tool) =>
                          t(
                            {
                              inspect_data_issues: "Inspected data issues",
                              lookup_product_records: "Read source records",
                              calculate_order: "Recalculated products",
                              dataset_summary: "Checked report provenance",
                            }[tool] ?? tool,
                          ),
                        )
                        .join(" · ")}
                    </p>
                  )}
                  {diagnostic.result ? (
                    <>
                      <p>{diagnostic.result.answer.summary}</p>
                      <details className="diagnostic-findings">
                        <summary>{t("View diagnosis and next steps")}</summary>
                        {diagnostic.result.answer.recommendations.map(
                          (finding) => (
                            <div key={finding.evidenceId}>
                              <button
                                onClick={() => {
                                  setSelected(finding.evidenceId);
                                  setPanel("calculation");
                                }}
                              >
                                {t("Inspect product")} · SKU {finding.sku}{" "}
                                <ArrowUpRight size={13} />
                              </button>
                              <p>{finding.explanation}</p>
                            </div>
                          ),
                        )}
                        {diagnostic.result.answer.caveats.map(
                          (caveat, index) => (
                            <p className="muted" key={index}>
                              {caveat}
                            </p>
                          ),
                        )}
                      </details>
                    </>
                  ) : diagnostic.error ? (
                    <div role="alert">
                      {diagnostic.status === "failed" ? (
                        <AgentFailure error={diagnostic.error} language={language} />
                      ) : translateError(language, diagnostic.error)}
                    </div>
                  ) : (
                    <p>
                      {t(
                        "The agent reads affected records and reruns calculations to explain the blockers and next steps.",
                      )}
                    </p>
                  )}
                  {diagnostic.status === "failed" && (
                    <button
                      className="secondary"
                      disabled={diagnostic.attempt >= 2}
                      onClick={retryDiagnostic}
                    >
                      {t("Retry diagnosis")}
                    </button>
                  )}
                  {diagnostic.status === "disabled" && (
                    <button
                      className="secondary"
                      onClick={() => setPanel("agent")}
                    >
                      {t("Review agent permissions")}
                    </button>
                  )}
                </section>
              )}
              <section className="metrics" aria-label={t("Ordering summary")}>
                <div>
                  <span>{t("REPLENISHMENT")}</span>
                  <strong>
                    {
                      regular.filter((r) => (r.cases ?? 0) > 0 && !r.blocked)
                        .length
                    }
                    <small>{t(" products")}</small>
                  </strong>
                  <p>{t("Below proposed coverage target")}</p>
                </div>
                <div>
                  <span>{t("LTO OPPORTUNITIES")}</span>
                  <strong>
                    {lto.length}
                    <small>{t(" products")}</small>
                  </strong>
                  <p>{t("Offers from your price reports")}</p>
                </div>
                <div>
                  <span>{t("REVIEWED DRAFT")}</span>
                  <strong>
                    {reviewed.length}
                    <small>{t(" decisions")}</small>
                  </strong>
                  <p>
                    {money(draftCost)}
                    {t(" reviewed supplier spend")}
                  </p>
                </div>
                <div className="metric-action">
                  <span>{t("HUMAN REVIEW REQUIRED")}</span>
                  <button
                    disabled={!reviewed.length || busy}
                    className="primary"
                    onClick={exportDraft}
                  >
                    <Download size={16} />
                    {t(" Export draft")}
                  </button>
                  <button
                    disabled={!reviewed.length || busy}
                    className="secondary"
                    data-testid="order-report"
                    onClick={() => void task(generateOrderReport)}
                  >
                    {t(" Generate Order Report")}
                  </button>
                  <p>{t("Drafts only · no orders are placed")}</p>
                </div>
              </section>
              <div className="workspace">
                <section className="queue">
                  <div className="queue-heading">
                    <div className="tabs" aria-label={t("Ordering lists")}>
                      <button
                        className={list === "regular" ? "tab selected" : "tab"}
                        onClick={() => setList("regular")}
                      >
                        {t("Regular replenishment ")}
                        <span>{view === "review" ? regular.filter((r) => decisions[r.id]).length : regular.length}</span>
                      </button>
                      <button
                        className={list === "lto" ? "tab selected" : "tab"}
                        onClick={() => setList("lto")}
                      >
                        {t("LTO offers ")}
                        <span>{view === "review" ? lto.filter((r) => decisions[r.id]).length : lto.length}</span>
                      </button>
                    </div>
                    <button
                      className="icon-btn"
                      aria-label={t("Edit ordering rules")}
                      onClick={() => setModal("rules")}
                    >
                      <SlidersHorizontal size={18} />
                    </button>
                  </div>
                  <div className="queue-tools">
                    <div className="search">
                      <Search size={16} />
                      <input
                        aria-label={t("Search products")}
                        placeholder={t("Search product or SKU")}
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    </div>
                    <select
                      aria-label={t("Filter recommendations")}
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    >
                      <option value="all">{t("All decisions")}</option>
                      <option value="buy">{t("Buy")}</option>
                      <option value="transfer">{t("Transfer")}</option>
                      <option value="wait">{t("Wait")}</option>
                      <option value="no-action">{t("No action")}</option>
                      <option value="blocked">{t("Data checks")}</option>
                    </select>
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>{t("Product")}</th>
                          <th>{t("On hand")}</th>
                          <th>{t("2wk sales")}</th>
                          <th>{t(view === "review" ? "Reviewed cases" : "Cases")}</th>
                          <th>{t(view === "review" ? "Reviewed action" : "Suggested")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pageRows.map((r) => (
                          <tr
                            key={r.id}
                            className={
                              row?.id === r.id ? "row selected-row" : "row"
                            }
                          >
                            <td>
                              <button
                                className="product-cell"
                                onClick={() => {
                                  setSelected(r.id);
                                  setPanel("calculation");
                                }}
                              >
                                <span
                                  className={
                                    "product-icon " + r.category.toLowerCase()
                                  }
                                >
                                  <Wine size={17} />
                                </span>
                                <span>
                                  <strong>{r.name.split(" · ")[0]}</strong>
                                  <small>
                                    {r.sku} <span>·</span>{" "}
                                    {r.name.split(" · ")[1] ?? r.category}
                                  </small>
                                  {view === "review" && (
                                    <small className="calculated-suggestion">
                                      {t("Calculated suggestion:")}{" "}
                                      {r.blocked ? t("Withheld") : <>{labels[r.action]} · {number(r.cases)}{t(" cases")}</>}
                                    </small>
                                  )}
                                </span>
                                {decisions[r.id] && (
                                  <Check className="review-check" size={14} />
                                )}
                              </button>
                            </td>
                            <td>{number(r.stock.onHand)}</td>
                            <td>{number(r.stock.sales14)}</td>
                            <td>
                              <b>{number(view === "review" ? decisions[r.id].cases : r.cases)}</b>
                            </td>
                            <td>
                              <span
                                className={
                                  "status " + (view === "review" ? decisions[r.id].action : r.blocked ? "blocked" : r.action)
                                }
                              >
                                {view === "review" ? labels[decisions[r.id].action] : r.blocked ? t("Data check") : labels[r.action]}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {!visible.length && (
                      <div className="no-results">
                        <Search size={24} />
                        <h3>
                          {view === "review"
                            ? t("No reviewed decisions yet")
                            : t("No matching products")}
                        </h3>
                        <p>
                          {view === "review"
                            ? t(
                                "Open a product in the order workspace and save a draft decision.",
                              )
                            : t(
                                "Adjust your search, filter or report selection.",
                              )}
                        </p>
                        <button
                          className="secondary"
                          onClick={() => {
                            setSearch("");
                            setFilter("all");
                            setView("workspace");
                          }}
                        >
                          {t("Show all products")}
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="queue-footer">
                    <span>
                      {visible.length}
                      {t(" products shown · ")}
                      {settings.coverage}
                      {t("d coverage + ")}
                      {settings.lead}
                      {t("d lead + ")}
                      {settings.safety}
                      {t("d safety")}
                    </span>
                    <span>{t("Provisional rules")}</span>
                  </div>
                  {pageCount > 1 && (
                    <div className="pagination">
                      <button
                        className="secondary"
                        disabled={activePage === 0}
                        onClick={() => {
                          setPage(activePage - 1);
                          setSelected("");
                        }}
                      >
                        {t("Previous")}
                      </button>
                      <span>
                        {t("Page ")}
                        {activePage + 1}
                        {t(" of ")}
                        {pageCount}
                        {t(" · 50 per page")}
                      </span>
                      <button
                        className="secondary"
                        disabled={activePage >= pageCount - 1}
                        onClick={() => {
                          setPage(activePage + 1);
                          setSelected("");
                        }}
                      >
                        {t("Next")}
                      </button>
                    </div>
                  )}
                </section>
                <aside className="details" id="detail-panel" ref={detailViewport}>
                  <div className="detail-tabs">
                    <button
                      className={panel === "calculation" ? "selected" : ""}
                      onClick={() => setPanel("calculation")}
                    >
                      {t("Calculation")}
                    </button>
                    <button
                      className={panel === "agent" ? "selected" : ""}
                      onClick={() => setPanel("agent")}
                    >
                      <Sparkles size={14} />
                      {t(" AI service")}
                    </button>
                  </div>
                  {panel === "calculation" ? (
                    row ? (
                      <>
                        <div className="detail-top">
                          <div className="eyebrow">
                            {t("PRODUCT DECISION ")}
                            <span>{row.sku}</span>
                          </div>
                          <h2>{row.name.split(" · ")[0]}</h2>
                          <p>
                            {t(row.category)} ·{" "}
                            {row.name.split(" · ")[1] ?? t("Report product")}
                          </p>
                          {view === "review" && decisions[row.id] && (
                            <section className="saved-decision" aria-label={t("Saved human decision")}>
                              <small>{t("Saved human decision")}</small>
                              <strong>{labels[decisions[row.id].action]} · {number(decisions[row.id].cases)}{t(" cases")}</strong>
                              {decisions[row.id].donor && <p>{t("Donor store")}: {decisions[row.id].donor}</p>}
                              <p className="saved-decision-note">{decisions[row.id].note || t("No review note")}</p>
                            </section>
                          )}
                          <div className="recommendation">
                            <div>
                              <small>{t(view === "review" ? "Original calculated suggestion" : "SUGGESTED QUANTITY")}</small>
                              <strong>
                                {number(row.cases)}
                                <span>{t(" cases")}</span>
                              </strong>
                            </div>
                            <span
                              className={
                                "status " +
                                (row.blocked ? "blocked" : row.action)
                              }
                            >
                              {row.blocked ? t("Withheld") : labels[row.action]}
                            </span>
                          </div>
                          {list === "lto" && (
                            <div className="promo-info">
                              <strong>
                                {money(row.price)}
                                {t(" / unit")}{" "}
                                <span>
                                  {t("Save ")}
                                  {money(row.savings)}
                                </span>
                              </strong>
                              <small>
                                {row.start && row.end
                                  ? `${formatDate(language, row.start)} → ${formatDate(language, row.end)} (${language === "zh-CN" ? "报表日期" : "report dates"})`
                                  : t(row.promotion)}
                              </small>
                              <small>
                                {t(
                                  "Dates come from the uploaded report.",
                                )}
                              </small>
                            </div>
                          )}
                        </div>
                        <div className="detail-body">
                          {row.reasons.length > 0 && (
                            <div
                              className={
                                row.blocked ? "data-warning" : "data-info"
                              }
                            >
                              <AlertTriangle size={15} />
                              <div>
                                {row.reasons.map((r, i) => (
                                  <p key={i}>{t(r)}</p>
                                ))}
                              </div>
                            </div>
                          )}
                          <h3>{t("How we got here")}</h3>
                          <ol className="calculation-steps">
                            {row.steps.map((s, i) => (
                              <li key={i}>
                                <span>{i + 1}</span>
                                {t(s)}
                              </li>
                            ))}
                          </ol>
                          <div className="stock-strip">
                            <div>
                              <small>{t("In transit")}</small>
                              <b>
                                {number(row.stock.inTransit)}
                                {t(" units")}
                              </b>
                            </div>
                            <div>
                              <small>{t("Case pack")}</small>
                              <b>
                                {number(row.stock.casePack)}
                                {t(" units")}
                              </b>
                            </div>
                            <div>
                              <small>{t("Calculated buy value")}</small>
                              <b>{money(row.cost)}</b>
                            </div>
                          </div>
                          <h3>
                            {t("Across your stores ")}
                            <span>{t("Reference only")}</span>
                          </h3>
                          {row.donors.length ? (
                            row.donors.map((d) => (
                              <div className="donor-card" key={d.store}>
                                <div>
                                  <strong>{d.store}</strong>
                                  <span>
                                    {number(d.cases)}
                                    {t(" cases available")}
                                  </span>
                                </div>
                                <p>
                                  {number(d.onHand)}
                                  {t(" on hand · ")}
                                  {number(d.sales14)}{" "}
                                  {t("sold / 2wk · reserve ")}
                                  {number(d.reserve)}
                                  {t(" units")}
                                </p>
                                <small>{t(d.reason)}</small>
                              </div>
                            ))
                          ) : (
                            <p className="muted">
                              {t(
                                "Upload other-store inventory and sales to evaluate a transfer. Never infer it from a public store finder.",
                              )}
                            </p>
                          )}
                          <div className="decision-form">
                            <h3>
                              {t("Your decision ")}
                              <span>{t("Draft only")}</span>
                            </h3>
                            <div className="action-buttons">
                              {(Object.keys(labels) as Action[]).map((a) => (
                                <button
                                  key={a}
                                  className={action === a ? "chosen" : ""}
                                  onClick={() => {
                                    setAction(a);
                                    if (a === "wait" || a === "no-action")
                                      setCases(0);
                                    else setCases(row.cases ?? 0);
                                  }}
                                >
                                  {labels[a]}
                                </button>
                              ))}
                            </div>
                            <div className="form-grid">
                              <label>
                                {t("Cases")}
                                <input
                                  aria-label={t("Override cases")}
                                  type="number"
                                  min="0"
                                  max="10000"
                                  step="1"
                                  disabled={
                                    action === "wait" || action === "no-action"
                                  }
                                  value={cases}
                                  onChange={(e) =>
                                    setCases(Number(e.target.value))
                                  }
                                />
                              </label>
                              {action === "transfer" && (
                                <label>
                                  {t("Donor store")}
                                  <select
                                    aria-label={t("Donor store")}
                                    value={donor}
                                    onChange={(e) => setDonor(e.target.value)}
                                  >
                                    <option value="">
                                      {t("Choose donor")}
                                    </option>
                                    {row.donors.map((d) => (
                                      <option key={d.store}>{d.store}</option>
                                    ))}
                                  </select>
                                </label>
                              )}
                            </div>
                            <label>
                              {t("Reason / review note")}
                              <textarea
                                aria-label={t("Decision note")}
                                placeholder={t(
                                  "Required when overriding the suggestion",
                                )}
                                value={note}
                                onChange={(e) => setNote(e.target.value)}
                                maxLength={1000}
                              />
                            </label>
                            <button
                              className="primary full"
                              disabled={
                                busy ||
                                agentBusy ||
                                (row.blocked &&
                                  (action === "buy" || action === "transfer"))
                              }
                              onClick={saveDecision}
                            >
                              <Check size={16} />
                              {t(" Save draft decision")}
                            </button>
                            <small className="draft-disclaimer">
                              {t(
                                "Saving never places an order or moves inventory.",
                              )}
                            </small>
                          </div>
                          <div className="evidence-label">
                            {t("Evidence ")}
                            {row.id}
                            {t(" · as of ")}
                            {formatDate(language, row.stock.asOf)}
                          </div>
                        </div>
                      </>
                    ) : (
                      <div className="detail-empty">
                        <Package size={32} />
                        <p>{t("Select a product to inspect its evidence.")}</p>
                      </div>
                    )
                  ) : (
                    <div className="agent-panel">
                      <div className="agent-intro">
                        <span>
                          <Sparkles size={22} />
                        </span>
                        <h2>{t("A second pair of eyes.")}</h2>
                        <p>
                          {t(
                            "Ask about your order. AI service uses read-only calculation tools and returns evidence-linked recommendations.",
                          )}
                        </p>
                      </div>
                      <div className={`agent-mode${providerConnected ? "" : " offline"}`}>
                        <span />
                        {providerConnected
                          ? t("AI service enabled · usage may be charged")
                          : t("AI analysis is disconnected; local ordering is ready")}
                      </div>
                      {!providerConnected ? (
                        <div className="provider-settings">
                          {providerForm}
                          <p className="muted">
                            {t("Connecting does not grant permission to send uploaded reports for analysis.")}
                          </p>
                        </div>
                      ) : (
                        <details className="provider-settings">
                          <summary>{t("Configure agent connection")}</summary>
                          {providerForm}
                          <button
                            className="secondary"
                            disabled={busy || agentBusy || providerBusy}
                            onClick={() => void disconnectAgent()}
                          >
                            {t("Disconnect agent")}
                          </button>
                        </details>
                      )}
                      <div className="agent-permissions">
                        <strong>{t("Agent permissions")}</strong>
                        <p>
                          {t(
                            "Read relevant report records, inspect data issues and rerun calculation tools. Return evidence-linked repair guidance.",
                          )}
                        </p>
                        {dataset && !dataset.synthetic && (
                          <label>
                            <input
                              type="checkbox"
                              aria-label={t("Allow uploaded report analysis")}
                              checked={allowUploadedReports}
                              disabled={busy || agentBusy || !providerConnected}
                              onChange={(event) =>
                                void setReportPermission(event.target.checked)
                              }
                            />
                            <span>
                              {t(
                                "Allow relevant uploaded inventory and price records to be sent to AI service's configured model service for diagnosis.",
                              )}
                            </span>
                          </label>
                        )}
                      </div>
                      <label>
                        {t("Scenario coverage")}
                        <select
                          aria-label={t("Scenario coverage")}
                          value={scenario}
                          onChange={(e) => setScenario(Number(e.target.value))}
                        >
                          {[7, 14, 21, 28].map((d) => (
                            <option key={d} value={d}>
                              {d}
                              {t(" days")}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        {t("Question")}
                        <textarea
                          aria-label={t("Agent question")}
                          value={question}
                          maxLength={1000}
                          onChange={(e) => setQuestion(e.target.value)}
                        />
                      </label>
                      <button
                        className="primary full"
                        disabled={
                          !liveEnabled ||
                          agentBusy ||
                          busy ||
                          !question.trim() ||
                          (!!dataset &&
                            !dataset.synthetic &&
                            !allowUploadedReports)
                        }
                        onClick={analyze}
                      >
                        {agentBusy ? (
                          <LoaderCircle className="spin" size={16} />
                        ) : (
                          <Sparkles size={16} />
                        )}{" "}
                        {agentBusy
                          ? t("Checking evidence…")
                          : agent?.threadId
                            ? t("Ask a follow-up")
                            : t("Analyze this list")}
                      </button>
                      {dataset &&
                        !dataset.synthetic &&
                        !allowUploadedReports && (
                          <p className="muted">
                            {t(
                              "Allow uploaded report analysis above before asking the agent to analyze these reports.",
                            )}
                          </p>
                        )}
                      <small className="draft-disclaimer">
                        {t(
                          "Uses the selected list and scenario. 90-second timeout. Live errors stay visible.",
                        )}
                      </small>
                      {agentError && (
                        <div role="alert" className="data-warning agent-error">
                          <AgentFailure error={agentError} language={language} />
                        </div>
                      )}
                      {agent && (
                        <div className="agent-answer">
                          <div className="eyebrow">
                            {agent.mode === "live"
                              ? t("LIVE AI RESPONSE")
                              : t("OFFLINE RULE DEMO")}
                          </div>
                          <p>{t(displayedAnswer!.summary)}</p>
                          {displayedAnswer!.recommendations.map((r) => (
                            <button
                              className="agent-rec"
                              key={r.evidenceId}
                              onClick={() => {
                                setSelected(r.evidenceId);
                                setPanel("calculation");
                              }}
                            >
                              <div>
                                <strong>SKU {r.sku}</strong>
                                <span>
                                  {r.cases === null
                                    ? t("Quantity withheld")
                                    : `${r.cases} cases`}{" "}
                                  · {labels[r.action]}
                                </span>
                              </div>
                              <p>{t(r.explanation)}</p>
                              <small>
                                {r.evidenceId} <ArrowUpRight size={12} />
                              </small>
                            </button>
                          ))}
                          <div className="validated">
                            <Check size={13} />
                            {t(
                              " Quantities and actions validated against evidence",
                            )}
                          </div>
                          <small>
                            {t("Tools:")}{" "}
                            {agent.toolCalls.join(", ") ||
                              t("none · deterministic offline mode")}
                          </small>
                          {displayedAnswer!.caveats.map((c, i) => (
                            <p className="caveat" key={i}>
                              {t(c)}
                            </p>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </aside>
              </div>
              <footer className="page-footer">
                <span>
                  <span className="fresh-dot" />
                  {dataset.sources.length}
                  {t(" reports ·")}{" "}
                  {dataset.synthetic
                    ? t("Synthetic provenance")
                    : t("User-uploaded data")}{" "}
                  {t("· rules v1")}
                </span>
                <button onClick={() => setModal("reset")}>
                  <RefreshCw size={13} />
                  {t(" Reset workspace")}
                </button>
              </footer>
            </>
          )}
        </div>
      </main>
      {modal && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) dismissModal();
          }}
        >
          <section
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modal-title"
          >
            <div className="modal-heading">
              <div>
                <div className="eyebrow">{t("CELLAR PILOT")}</div>
                <h2 id="modal-title">
                  {modal === "reports"
                    ? t("Bring your reports together.")
                    : modal === "rules"
                      ? t("Make the assumptions yours.")
                      : modal === "reset"
                        ? t("Reset this workspace?")
                        : t("A practical ordering pilot.")}
                </h2>
              </div>
              <button
                className="icon-btn"
                aria-label={t("Close dialog")}
                onClick={dismissModal}
              >
                <X size={20} />
              </button>
            </div>
            {modal === "reports" ? (
              <>
                <p className="muted">
                  {t(
                    "Add CSV/TSV, XLS/XLSX/XLSB/ODS workbooks, PDF reports, or scanned PNG/JPEG images in any order. We detect common delimited-text separators, check each worksheet's columns and records, identify report types and tell you what is missing before importing. Scans use local OCR and require your review.",
                  )}
                </p>
                <MiniAppSampleReportsButton
                  language={language}
                  disabled={busy || agentBusy || inspecting || uploads.length > 0}
                  onClick={() => void trySampleReports()}
                />
                <label
                  className={`report-dropzone${dragging ? " dragging" : ""}${busy || agentBusy ? " disabled" : ""}`}
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (!busy && !agentBusy) setDragging(true);
                  }}
                  onDragLeave={(event) => {
                    if (
                      !event.currentTarget.contains(event.relatedTarget as Node)
                    )
                      setDragging(false);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDragging(false);
                    if (!busy && !agentBusy)
                      addReports(Array.from(event.dataTransfer.files));
                  }}
                >
                  <Upload size={26} />
                  <strong>{t("Drop your reports here, all together.")}</strong>
                  <span>
                    {t(
                      "Or choose files. We identify each report and check its format.",
                    )}
                  </span>
                  <small>
                    {t(
                    "CSV/TSV, multi-sheet XLS/XLSX/XLSB/ODS, PDF, or single-page PNG/JPEG scan · CSV/TSV up to 150 MB; single-sheet XLSX history up to 150 MB; other files 5 MB · 20 files / 160 MB total",
                    )}
                  </small>
                  <input
                    aria-label={t("Upload report files")}
                    type="file"
                    multiple
                    accept=".csv,.tsv,.xls,.xlsx,.xlsb,.ods,.pdf,.png,.jpg,.jpeg"
                    disabled={busy || agentBusy}
                    onChange={(event) => {
                      addReports(Array.from(event.target.files ?? []));
                      event.target.value = "";
                    }}
                  />
                </label>
                {uploads.length > 0 && (
                  <div className="report-intake">
                    <div
                      className="intake-heading"
                      role="status"
                      aria-live="polite"
                    >
                      <strong>
                        {inspecting || !inspection
                          ? t("Checking report formats…")
                          : t("File check complete")}
                      </strong>
                      <small>
                        {t("Checked locally; files stay on this computer.")}
                      </small>
                    </div>
                    {inspection && (
                      <div
                        className={`bundle-summary ${inspection.missing.length ? "incomplete" : "complete"}`}
                      >
                        <strong>
                          {t(
                            inspection.missing.length
                              ? "Missing reports"
                              : "All report types found",
                          )}
                        </strong>
                        {inspection.missing.length > 0 && (
                          <p>
                            {inspection.missing
                              .map((kind) => reportLabels[kind])
                              .join(" · ")}
                          </p>
                        )}
                        <small>
                          {t(
                            inspection.missing.length
                              ? "You can import available reports. Missing data limits ordering, transfers or LTO suggestions. Add more files to complete this bundle."
                              : "Review the file checks, then import this bundle.",
                          )}
                        </small>
                      </div>
                    )}
                    {inspection?.files.some((file) => file.ocr) && (
                      <div className="data-warning ocr-review-warning" role="alert">
                        <p>{t("OCR extracted these scanned tables on this computer. Compare every value with the original file before importing.")}</p>
                        <label className="ocr-review-confirmation">
                          <input
                            type="checkbox"
                            checked={reviewedOcr}
                            onChange={(event) => setReviewedOcr(event.target.checked)}
                            disabled={busy || agentBusy}
                          />
                          <span>{t("I reviewed all OCR-extracted values against the original files.")}</span>
                        </label>
                      </div>
                    )}
                    <ul className="intake-files">
                      {uploads.map((upload, index) => {
                        const checks = inspection?.files.filter((file) => file.index === index) ?? [];
                        const status = checks.some((file) => file.status === "invalid")
                          ? "invalid"
                          : checks.some((file) => file.status === "ambiguous")
                            ? "ambiguous"
                            : checks.some((file) => file.status === "mapping-needed")
                              ? "mapping-needed"
                              : checks.length ? "valid" : "pending";
                        return (
                          <li
                            className={`intake-file ${status}`}
                            key={upload.id}
                          >
                            <div className="intake-file-heading">
                              <FileSpreadsheet size={17} />
                              <strong>{upload.file.name}</strong>
                              <button
                                className="icon-btn"
                                aria-label={`${t("Remove file")}: ${upload.file.name}`}
                                disabled={busy || agentBusy}
                                onClick={() =>
                                  changeUploads(
                                    uploads.filter(
                                      (item) => item.id !== upload.id,
                                    ),
                                  )
                                }
                              >
                                <X size={15} />
                              </button>
                            </div>
                            {checks.length ? (
                              checks.map((check) => (
                              <div className="intake-sheet-check" key={`${check.sheetIndex ?? "file"}-${check.sheetName ?? ""}`}>
                                {check.sheetName && <strong>{check.sheetName}</strong>}
                                <div className="intake-file-meta">
                                  <span
                                    className={`intake-status ${check.status}`}
                                  >
                                    {check.status === "valid" ? (
                                      <Check size={13} />
                                    ) : (
                                      <AlertTriangle size={13} />
                                    )}
                                    {t(
                                      check.status === "valid"
                                        ? "Format verified"
                                        : check.status === "ambiguous"
                                          ? "Confirm report type"
                                          : check.status === "mapping-needed"
                                            ? "Map report columns"
                                            : "Format needs attention",
                                    )}
                                  </span>
                                  {check.rows > 0 && (
                                    <small>
                                      {number(check.rows)}
                                      {t(check.rows === 1 ? " row" : " rows")}
                                    </small>
                                  )}
                                  <select
                                    aria-label={`${t("Report type")}: ${upload.file.name}${check.sheetName ? ` / ${check.sheetName}` : ""}`}
                                    value={check.sheetIndex === undefined
                                      ? upload.kind ?? check.kind ?? ""
                                      : upload.sheetKinds?.[check.sheetIndex] ?? check.kind ?? ""}
                                    disabled={busy || agentBusy}
                                    onChange={(event) =>
                                      changeUploads(
                                        uploads.map((item) =>
                                          item.id === upload.id
                                            ? check.sheetIndex === undefined
                                              ? { ...item, kind: (event.target.value || undefined) as ReportKind | undefined }
                                              : {
                                                  ...item,
                                                  sheetKinds: {
                                                    ...item.sheetKinds,
                                                    [check.sheetIndex]: (event.target.value || undefined) as ReportKind | undefined,
                                                  },
                                                }
                                            : item,
                                        ),
                                      )
                                    }
                                  >
                                    <option value={check.kind ?? ""}>
                                      {check.kind
                                        ? `${t("Auto-detected")}: ${reportLabels[check.kind]}`
                                        : t("Choose report type")}
                                    </option>
                                    {(check.candidates.length
                                      ? check.candidates
                                      : reportKinds
                                    )
                                      .filter((kind) => kind !== check.kind)
                                      .map((kind) => (
                                      <option key={kind} value={kind}>
                                        {reportLabels[kind]}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                {check.error ? (
                                  <p className="intake-error" role="alert">
                                    {translateError(language, check.error)}
                                  </p>
                                ) : (
                                  <p>{t(check.reason)}</p>
                                )}
                                {(check.status === "mapping-needed" ||
                                  (upload.sheetMappings?.[check.sheetIndex ?? 0] !== undefined)) && (
                                  <div className="header-mapping">
                                    <label>
                                      {t("Header row")}
                                      <select
                                        aria-label={`${t("Header row")}: ${upload.file.name}`}
                                        value={String(upload.sheetMappings?.[check.sheetIndex ?? 0]?.headerRow ?? check.headerRow ?? check.headerCandidates?.[0]?.row ?? "")}
                                        disabled={busy || agentBusy}
                                        onChange={(event) => {
                                          const sheet = check.sheetIndex ?? 0;
                                          const row = Number(event.target.value);
                                          changeUploads(uploads.map((item) => item.id === upload.id ? {
                                            ...item,
                                            sheetMappings: {
                                              ...item.sheetMappings,
                                              [sheet]: { headerRow: row, columns: {} },
                                            },
                                          } : item));
                                        }}
                                      >
                                        {(check.headerCandidates ?? []).map((candidate) => (
                                          <option key={candidate.row} value={candidate.row}>
                                            {t("Row")} {candidate.row + 1}: {candidate.headers.filter(Boolean).slice(0, 5).join(" · ").slice(0, 100)}
                                          </option>
                                        ))}
                                      </select>
                                    </label>
                                    {(() => {
                                      const sheet = check.sheetIndex ?? 0;
                                      const kind = upload.sheetKinds?.[sheet] ?? upload.kind;
                                      const mapping = upload.sheetMappings?.[sheet];
                                      const headerRow = mapping?.headerRow ?? check.headerRow ?? check.headerCandidates?.[0]?.row;
                                      const candidate = check.headerCandidates?.find((item) => item.row === headerRow);
                                      if (!kind || !candidate) return <p>{t("Choose a report type, then map each field to the matching source column. Required fields must be mapped.")}</p>;
                                      return <div className="mapping-fields">
                                        {mappingProfilesWarning && <p role="alert">{t("Saved mapping profiles could not be read. Their file was preserved and new profiles are disabled.")}</p>}
                                        {mappingFieldsByKind[kind].map(({ key, required }) => (
                                          <label key={key}>
                                            {t(key === "store" ? "Store field" : key)}{required ? " *" : ""}
                                            <select
                                              aria-label={`${t(key === "store" ? "Store field" : key)}${required ? " *" : ""}: ${upload.file.name}`}
                                              value={mapping?.columns[key] === undefined ? "" : String(mapping.columns[key])}
                                              disabled={busy || agentBusy}
                                              onChange={(event) => {
                                                const sheetIndex = check.sheetIndex ?? 0;
                                                const current = upload.sheetMappings?.[sheetIndex];
                                                const columns = { ...current?.columns };
                                                if (event.target.value === "") delete columns[key];
                                                else columns[key] = Number(event.target.value);
                                                changeUploads(uploads.map((item) => item.id === upload.id ? {
                                                  ...item,
                                                  sheetMappings: {
                                                    ...item.sheetMappings,
                                                    [sheetIndex]: { headerRow: headerRow ?? 0, columns },
                                                  },
                                                } : item));
                                              }}
                                            >
                                              <option value="">{required ? t("Select source column") : t("Do not map")}</option>
                                              {candidate.headers.map((header, column) => header ? (
                                                <option key={column} value={column}>{header.slice(0, 100)} ({column + 1})</option>
                                              ) : null)}
                                            </select>
                                          </label>
                                        ))}
                                        <div className="mapping-profile-tools">
                                          <p>{t(kind === "calendar" ? "Calendar profiles describe store-local event dates and explicitly covered date ranges." : kind === "assortment" ? "Assortment profiles describe point-in-time store catalogs and explicit completeness." : "Mapped values must use the expected sellable-unit quantities and CAD price per sellable unit. Confirm before applying a saved profile.")}</p>
                                          {mappingProfiles.filter((profile) => profile.fingerprint === check.mappingFingerprint && profile.kind === kind).map((profile) => (
                                            <button key={profile.id} type="button" disabled={busy || agentBusy || upload.mappingConfirmed?.[sheet] !== true} onClick={() => changeUploads(uploads.map((item) => item.id === upload.id ? {
                                              ...item,
                                              sheetKinds: { ...item.sheetKinds, [sheet]: profile.kind },
                                              sheetMappings: { ...item.sheetMappings, [sheet]: { headerRow: profile.headerRow, columns: profile.columns } },
                                            } : item))}>{t("Use saved profile")}: {profile.name}</button>
                                          ))}
                                          {mappingProfiles.some((profile) => profile.kind === kind) && !mappingProfiles.some((profile) => profile.kind === kind && profile.fingerprint === check.mappingFingerprint) && <p>{t("Saved profile layout differs. Map and review this sheet again.")}</p>}
                                          <label className="mapping-profile-confirm"><input type="checkbox" checked={upload.mappingConfirmed?.[sheet] === true} onChange={(event) => changeUploads(uploads.map((item) => item.id === upload.id ? { ...item, mappingConfirmed: { ...item.mappingConfirmed, [sheet]: event.target.checked } } : item))} />{t(kind === "calendar" ? "I verified this calendar's store, snapshot date, coverage dates and event labels." : kind === "assortment" ? "I verified this assortment snapshot's store, date, coverage and product identifiers." : "I verified this report uses sellable-unit quantities and CAD per sellable unit.")}</label>
                                          <label>{t("Profile name")}<input value={profileName} maxLength={60} onChange={(event) => setProfileName(event.target.value)} /></label>
                                          <button type="button" disabled={busy || agentBusy || mappingProfilesWarning || !profileName.trim() || !check.mappingFingerprint || upload.mappingConfirmed?.[sheet] !== true || mappingFieldsByKind[kind].filter((field) => field.required).some((field) => mapping?.columns[field.key] === undefined)} onClick={() => {
                                            const profile: MappingProfile = { schemaVersion: 1, id: crypto.randomUUID(), name: profileName.trim(), kind, fingerprint: check.mappingFingerprint!, headerRow: headerRow ?? 0, columns: mapping?.columns ?? {}, units: kind === "calendar" ? "store-scoped-event-calendar-dates" : kind === "assortment" ? "store-scoped-assortment-snapshots" : kind === "inbound" ? "store-scoped-inbound-receipts" : "canonical-sellable-units-and-cad-per-sellable-unit", reviewedAt: new Date().toISOString() };
                                            void api("mapping-profiles", profile).then((response) => response.json()).then((result) => { setMappingProfiles(result.profiles ?? []); setProfileName(""); }).catch((error) => setError(error instanceof Error ? error.message : "Request failed."));
                                          }}>{t("Save reviewed profile")}</button>
                                        </div>
                                      </div>;
                                    })()}
                                  </div>
                                )}
                                {check.warnings.length > 0 && (
                                  <details>
                                    <summary>
                                      {t("Data warnings")}:{" "}
                                      {check.warnings.length}
                                    </summary>
                                    {check.warnings.map((warning, i) => (
                                      <p key={i}>{t(warning)}</p>
                                    ))}
                                  </details>
                                )}
                              </div>
                              ))
                            ) : (
                              <p>{t("Waiting for file check…")}</p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
                {dataset && (
                  <div className="source-list">
                    <h3>{t("Loaded sources")}</h3>
                    {dataset.sources.map((s, i) => (
                      <div key={i}>
                        <FileSpreadsheet size={14} />
                        <span>{s.name}</span>
                        <small>
                          {s.rows}
                          {t(" rows")}
                        </small>
                      </div>
                    ))}
                    {historyAnalytics.rows > 0 && (
                      <div className="history-summary">
                        <h4>{t("Historical sales summary")}</h4>
                        <p>
                          {number(historyAnalytics.rows)} {t(historyAnalytics.rows === 1 ? "dated observation" : "dated observations")} · {number(historyAnalytics.series)} {t("store / SKU series")} · {number(historyAnalytics.stores)} {t(historyAnalytics.stores === 1 ? "store" : "stores")}
                        </p>
                        <p>
                          {historyAnalytics.from} → {historyAnalytics.to} · {number(historyAnalytics.units)} {t("units sold")} · {number(historyAnalytics.stockoutFlags)} {t(historyAnalytics.stockoutFlags === 1 ? "stockout-flagged day" : "stockout-flagged days")}
                        </p>
                        <p>
                          {number(historyAnalytics.cleanDays)} {t("known clean daily observations")} · {number(historyAnalytics.patterns.smooth)} {t("smooth")}, {number(historyAnalytics.patterns.erratic)} {t("erratic")}, {number(historyAnalytics.patterns.intermittent)} {t("intermittent")}, {number(historyAnalytics.patterns.lumpy)} {t("lumpy")}, {number(historyAnalytics.patterns["zero-demand"])} {t("zero-demand")}, {number(historyAnalytics.patterns.unclassified)} {t("unclassified")}
                        </p>
                        <p>{t("Demand patterns use the latest contiguous clean daily run; annual indices require at least 24 complete clean months. ADI/CV² classes describe demand shape and do not establish liquor-store accuracy or select an ordering model.")}</p>
                        <p>{t("Historical sales feed the rolling-origin validation and conditional order proposals below. Missing dates are not zero sales.")}</p>
                        {dataset.calendar?.length ? <p>{t("Loaded event calendar declarations")}: {number(dataset.calendar.length)} · {t("Coverage dates must be complete and each snapshot availability date must reflect when it was actually known. Uncovered dates remain unknown.")}</p> : null}
                        {dataset.assortment?.length ? <p>{t("Loaded assortment snapshot rows")}: {number(dataset.assortment.length)} · {t("Missing SKUs in incomplete snapshots remain unknown.")}</p> : null}
                        {dataset.inboundReceipts?.length ? <p>{t("Loaded dated inbound receipt lines")}: {number(dataset.inboundReceipts.length)} · {t("Receipt units must reconcile to the inventory report's in-transit total; dated arrivals are credited on their expected day.")}</p> : null}
                        <div className="forecast-controls">
                          <label>
                            {t("Seasonal cycle")}
                            <select
                              aria-label={t("Seasonal cycle")}
                              value={backtestPeriod}
                              disabled={backtestBusy}
                              onChange={(event) =>
                                setBacktestPeriod(
                                  event.target.value === "auto" ? "auto" : Number(event.target.value) === 365 ? 365 : 7,
                                )
                              }
                            >
                              <option value={7}>{t("Weekly (7 days)")}</option>
                              <option value={365}>{t("Annual (365 days)")}</option>
                              <option value="auto">{t("Automatic (weekly or annual)")}</option>
                            </select>
                          </label>
                          <p className="muted">
                            {t("Automatic mode compares weekly and annual cycles on common origins. It needs two complete clean years and enough untouched outer windows; each outer fold freezes its own selected cycle, and the order proposal uses the final selected cycle.")}
                          </p>
                          <p className="muted">
                            {t("Annual seasonal-naive forecasts align on calendar dates. For a Feb 29 target without a prior-year Feb 29, the forecast averages prior-year Feb 28 and Mar 1. Annual ETS still uses a fixed 365-day index.")}
                          </p>
                          <button
                            className="secondary"
                            disabled={backtestBusy || globalBacktestBusy || !store}
                            onClick={runForecastBacktest}
                          >
                            {backtestBusy ? (
                              <LoaderCircle size={14} className="spin" />
                            ) : (
                              <RefreshCw size={14} />
                            )}
                            {t("Run rolling-origin backtest")}
                          </button>
                          <button
                            className="secondary"
                            disabled={backtestBusy || globalBacktestBusy || !historyAnalytics.rows}
                            onClick={runGlobalForecastBacktest}
                          >
                            {globalBacktestBusy ? (
                              <LoaderCircle size={14} className="spin" />
                            ) : (
                              <Sparkles size={14} />
                            )}
                            {t("Run pooled forecast experiment (diagnostic only)")}
                          </button>
                          {dataset.calendar?.length && globalBacktest?.calendarIncluded && (
                            <button
                              className="secondary"
                              disabled={calendarPlaceboBusy || ["queued", "running"].includes(calendarPlaceboJob?.status ?? "")}
                              onClick={startCalendarPlacebo}
                            >
                              {calendarPlaceboBusy || ["queued", "running"].includes(calendarPlaceboJob?.status ?? "") ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
                              {t("Run calendar placebo experiment")}
                            </button>
                          )}
                        </div>
                        <p>
                          {t("Forecast order horizon")}: {settings.lead + settings.coverage + settings.safety} {t("days (lead, coverage and safety).")}
                        </p>
                        {backtestError && (
                          <p className="forecast-error" role="alert">
                            {translateError(language, backtestError)}
                          </p>
                        )}
                        {globalBacktestError && (
                          <p className="forecast-error" role="alert">
                            {translateError(language, globalBacktestError)}
                          </p>
                        )}
                        {globalBacktest && (
                          <div className="forecast-results">
                            <h5>{t("Pooled model experiment")}</h5>
                            <p>{t("Experimental pooled LightGBM results compare the same store / SKU rows and untouched time windows against simple baselines. They are diagnostics only and never change order proposals.")}</p>
                            <p>{t("SKU identity is evaluated as a paired feature ablation on identical rows, folds and targets. Only SKU identities present in training rows are scored; this does not test cold-start or unseen SKUs.")}</p>
                            <p>{t("Unseen-SKU identity is a separate leave-SKU-out diagnostic: selected SKU labels are removed from every training row across stores, while the SKU keeps its preceding 56 clean days of features. This is a warm-start transfer check, not a zero-history cold start or an ordering recommendation.")}</p>
                            {globalBacktest.calendarIncluded && <p>{t("The store event calendar model uses only calendar snapshots available at each historical forecast origin. Dates outside a declared complete coverage interval are marked unknown. It is paired on the same scored rows and never changes order proposals.")}</p>}
                            {globalBacktest.calendarCoverage && <p>{t("Calendar rows with known coverage")}: {number(globalBacktest.calendarCoverage.knownRows)} / {number(globalBacktest.calendarCoverage.scoredRows)} · {t("Unknown calendar rows")}: {number(globalBacktest.calendarCoverage.unknownRows)}</p>}
                            <p>{t("This local model has not been validated on representative liquor-store histories. Do not treat these metrics as proof of forecast accuracy or an ordering recommendation.")}</p>
                            <p>
                              {t("Status")}: {t(globalBacktest.status)} · {number(globalBacktest.totalSeries)} {t("store / SKU series")} · {globalBacktest.horizonDays} {t("days per holdout")} · {number(globalBacktest.origins.length)} / {number(globalBacktest.minimumOuterOrigins)} {t("outer windows")}
                            </p>
                            {globalBacktest.aggregate && (
                              <>
                                <p><strong>{t("Aggregate comparison")}</strong></p>
                                <ScrollTable language={language} className="model-diagnostics aggregate-diagnostics">
                                  <table>
                                    <thead>
                                      <tr>
                                        <th>{t("Forecast model")}</th>
                                        <th>{t("Rows scored")}</th>
                                        <th>{t("MAE (units/day)")}</th>
                                        <th>{t("WAPE")}</th>
                                        <th>{t("Bias percent")}</th>
                                        <th className="series-diagnostics-spacer" aria-hidden="true" />
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {([
                                        ["Pooled LightGBM (SKU identity off)", globalBacktest.aggregate.model],
                                        ["Pooled LightGBM + SKU identity", globalBacktest.aggregate.skuIdentityModel],
                                        ...(globalBacktest.aggregate.unseenSkuIdentity ? [["Pooled LightGBM on held-out SKU identities", globalBacktest.aggregate.unseenSkuIdentity] as const] : []),
                                        ...(globalBacktest.aggregate.unseenSkuRunRate28 ? [["Run-rate-28 on held-out SKU identities", globalBacktest.aggregate.unseenSkuRunRate28] as const] : []),
                                        ...(globalBacktest.aggregate.unseenSkuSeasonalNaive7 ? [["Seasonal-naive-7 on held-out SKU identities", globalBacktest.aggregate.unseenSkuSeasonalNaive7] as const] : []),
                                        ...(globalBacktest.aggregate.coldStartModel ? [["Cold-start transfer model (diagnostic only)", globalBacktest.aggregate.coldStartModel] as const] : []),
                                        ...(globalBacktest.aggregate.coldStartCatalogModel ? [["Assortment-aided cold-start transfer (diagnostic only)", globalBacktest.aggregate.coldStartCatalogModel] as const] : []),
                                        ...(globalBacktest.aggregate.coldStartPeerRate ? [["Same-store peer-rate baseline (cold-start)", globalBacktest.aggregate.coldStartPeerRate] as const] : []),
                                        ...(globalBacktest.aggregate.coldStartZero ? [["Zero-demand baseline (cold-start)", globalBacktest.aggregate.coldStartZero] as const] : []),
                                        ...(globalBacktest.aggregate.calendarModel ? [["Pooled LightGBM + store event calendar", globalBacktest.aggregate.calendarModel] as const] : []),
                                        ["Run-rate-28 baseline", globalBacktest.aggregate.runRate28],
                                        ["Seasonal-naive-7 baseline", globalBacktest.aggregate.seasonalNaive7],
                                      ] as const).map(([label, metrics]) => (
                                        <tr key={label}>
                                          <td>{t(label)}</td>
                                          <td>{number(metrics.rows)}</td>
                                          <td>{number(metrics.mae)}</td>
                                          <td>{metrics.wape === null ? "—" : formatNumber(language, metrics.wape * 100)}%</td>
                                          <td>{metrics.biasPercent === null ? "—" : formatNumber(language, metrics.biasPercent * 100)}%</td>
                                          <td className="series-diagnostics-spacer" aria-hidden="true" />
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </ScrollTable>
                                {globalBacktest.aggregate.unseenSkuIdentity && <p>{t("Unseen SKU identities evaluated")}: {number(globalBacktest.aggregate.unseenSkuCount)} · {number(globalBacktest.aggregate.unseenSkuIdentity.rows)} {t("paired held-out daily rows")}</p>}
                                {globalBacktest.aggregate.coldStartModel && <p>{t("Cold-start transfer support")}: {number(globalBacktest.aggregate.coldStartSkuCount)} {t("SKU identities")} · {number(globalBacktest.aggregate.coldStartOrigins)} {t("outer windows")} · {number(globalBacktest.aggregate.coldStartModel.rows)} {t("paired held-out daily rows")}<br />{t("This erases the held-out SKU's sales history and uses only same-store peer and calendar context. It evaluates transfer to an established SKU with erased history, not a new-item launch forecast or order quantity.")}</p>}
                                {globalBacktest.aggregate.coldStartCatalogModel && <p>{t("Assortment feature support")}: {number(globalBacktest.aggregate.coldStartCatalogSupportRows)} / {number(globalBacktest.aggregate.coldStartCatalogModel.rows)} {t("paired held-out daily rows")} · {t("category metadata rows")}: {number(globalBacktest.aggregate.coldStartCatalogCategoryRows)} · {t("brand metadata rows")}: {number(globalBacktest.aggregate.coldStartCatalogBrandRows)}<br />{t("The assortment-aided model uses only the latest explicitly observed category and brand on or before each historical origin. Missing SKUs in incomplete snapshots remain unknown; absence is never used to choose training or scoring rows. Metadata-assisted results are diagnostic and do not establish launch accuracy or change orders.")}</p>}
                                {globalBacktest.aggregate.coldStartModel && globalBacktest.aggregate.coldStartOrigins < globalBacktest.minimumOuterOrigins && <p>{t("Cold-start transfer has fewer than the required outer windows; treat it as exploratory.")}</p>}
                                {!globalBacktest.aggregate.coldStartModel && <p>{t("Cold-start transfer was withheld because there was not enough clean peer history and paired holdout support.")}</p>}
                                <details className="history-details">
                                  <summary>{t("Per-window diagnostic metrics")}</summary>
                                  <ScrollTable language={language} className="model-diagnostics window-diagnostics">
                                    <table>
                                      <thead>
                                        <tr>
                                          <th>{t("Outer origin")}</th>
                                          <th>{t("Eligible series")}</th>
                                          <th>{t("Identity-excluded series")}</th>
                                          <th>{t("Pooled model MAE")}</th>
                                          <th>{t("Pooled model WAPE")}</th>
                                          <th>{t("SKU identity MAE")}</th>
                                          <th>{t("SKU identity WAPE")}</th>
                                          <th>{t("Run-rate MAE")}</th>
                                          <th>{t("Run-rate WAPE")}</th>
                                          <th>{t("Seasonal-naive MAE")}</th>
                                          <th>{t("Seasonal-naive WAPE")}</th>
                                          {globalBacktest.calendarIncluded && <th>{t("Calendar model MAE")}</th>}
                                          {globalBacktest.calendarIncluded && <th>{t("Calendar model WAPE")}</th>}
                                          <th className="series-diagnostics-spacer" aria-hidden="true" />
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {globalBacktest.origins.map((origin) => (
                                          <tr key={origin.originDate}>
                                            <td>{origin.originDate}</td>
                                            <td>{number(origin.actualSeries)}</td>
                                            <td>{number(origin.identityExcludedSeries)}</td>
                                            <td>{number(origin.model.mae)}</td>
                                            <td>{origin.model.wape === null ? "—" : `${formatNumber(language, origin.model.wape * 100)}%`}</td>
                                            <td>{number(origin.skuIdentityModel.mae)}</td>
                                            <td>{origin.skuIdentityModel.wape === null ? "—" : `${formatNumber(language, origin.skuIdentityModel.wape * 100)}%`}</td>
                                            <td>{number(origin.runRate28.mae)}</td>
                                            <td>{origin.runRate28.wape === null ? "—" : `${formatNumber(language, origin.runRate28.wape * 100)}%`}</td>
                                            <td>{number(origin.seasonalNaive7.mae)}</td>
                                            <td>{origin.seasonalNaive7.wape === null ? "—" : `${formatNumber(language, origin.seasonalNaive7.wape * 100)}%`}</td>
                                            {globalBacktest.calendarIncluded && <td>{number(origin.calendarModel?.mae ?? null)}</td>}
                                            {globalBacktest.calendarIncluded && <td>{origin.calendarModel?.wape === null || !origin.calendarModel ? "—" : `${formatNumber(language, origin.calendarModel.wape * 100)}%`}</td>}
                                            <td className="series-diagnostics-spacer" aria-hidden="true" />
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </ScrollTable>
                                </details>
                                <details className="history-details">
                                  <summary>{t("Per-store / SKU diagnostic metrics")}</summary>
                                  <p>{t("Each row compares both paired LightGBM variants with the baselines on that series' same clean outer windows. Series below the minimum window count are exploratory only. This experiment never changes order proposals.")}</p>
                                  <ScrollTable language={language} className="series-diagnostics">
                                    <table>
                                      <thead>
                                        <tr>
                                          <th>{t("Store")}</th>
                                          <th>{t("SKU")}</th>
                                          <th>{t("Eligible outer windows")}</th>
                                          <th>{t("Window status")}</th>
                                          <th>{t("Pooled model MAE")}</th>
                                          <th>{t("Pooled model WAPE")}</th>
                                          <th>{t("SKU identity MAE")}</th>
                                          <th>{t("SKU identity WAPE")}</th>
                                          <th>{t("Run-rate MAE")}</th>
                                          <th>{t("Run-rate WAPE")}</th>
                                          <th>{t("Seasonal-naive MAE")}</th>
                                          <th>{t("Seasonal-naive WAPE")}</th>
                                          {globalBacktest.calendarIncluded && <th>{t("Calendar model MAE")}</th>}
                                          {globalBacktest.calendarIncluded && <th>{t("Calendar model WAPE")}</th>}
                                          <th className="series-diagnostics-spacer" aria-hidden="true" />
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {globalBacktest.seriesResults.map((series) => (
                                          <tr key={`${series.store}\u0000${series.sku}`}>
                                            <td>{series.store}</td>
                                            <td>{series.sku}</td>
                                            <td>{number(series.eligibleOrigins)} / {number(globalBacktest.minimumOuterOrigins)}</td>
                                            <td>{forecastStatusLabel(series.windowStatus)}</td>
                                            <td>{number(series.model.mae)}</td>
                                            <td>{series.model.wape === null ? "—" : `${formatNumber(language, series.model.wape * 100)}%`}</td>
                                            <td>{number(series.skuIdentityModel.mae)}</td>
                                            <td>{series.skuIdentityModel.wape === null ? "—" : `${formatNumber(language, series.skuIdentityModel.wape * 100)}%`}</td>
                                            <td>{number(series.runRate28.mae)}</td>
                                            <td>{series.runRate28.wape === null ? "—" : `${formatNumber(language, series.runRate28.wape * 100)}%`}</td>
                                            <td>{number(series.seasonalNaive7.mae)}</td>
                                            <td>{series.seasonalNaive7.wape === null ? "—" : `${formatNumber(language, series.seasonalNaive7.wape * 100)}%`}</td>
                                            {globalBacktest.calendarIncluded && <td>{number(series.calendarModel?.mae ?? null)}</td>}
                                            {globalBacktest.calendarIncluded && <td>{series.calendarModel?.wape === null || !series.calendarModel ? "—" : `${formatNumber(language, series.calendarModel.wape * 100)}%`}</td>}
                                            <td className="series-diagnostics-spacer" aria-hidden="true" />
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </ScrollTable>
                                </details>
                                <details className="history-details">
                                  <summary>{t("Store / category diagnostic metrics")}</summary>
                                  <p>{t("Category rows aggregate the same clean outer-window predictions by store and category. SKU count and eligible windows show support; groups below the configured window minimum are exploratory. This diagnostic does not select a model or change order proposals.")}</p>
                                  <ScrollTable language={language} className="series-diagnostics category-diagnostics">
                                    <table>
                                      <thead>
                                        <tr>
                                          <th>{t("Store")}</th>
                                          <th>{t("Category")}</th>
                                          <th>{t("Distinct SKUs")}</th>
                                          <th>{t("Scored daily rows")}</th>
                                          <th>{t("Eligible outer windows")}</th>
                                          <th>{t("Window status")}</th>
                                          <th>{t("Pooled model WAPE")}</th>
                                          <th>{t("Pooled model bias")}</th>
                                          <th>{t("SKU identity WAPE")}</th>
                                          <th>{t("Run-rate WAPE")}</th>
                                          <th>{t("Seasonal-naive WAPE")}</th>
                                          {globalBacktest.calendarIncluded && <th>{t("Calendar model WAPE")}</th>}
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {globalBacktest.categoryResults.map((group) => (
                                          <tr key={`${group.store}\u0000${group.category}`}>
                                            <td>{group.store}</td>
                                            <td>{group.category}</td>
                                            <td>{number(group.skuCount)}</td>
                                            <td>{number(group.model.rows)}</td>
                                            <td>{number(group.eligibleOrigins)} / {number(globalBacktest.minimumOuterOrigins)}</td>
                                            <td>{forecastStatusLabel(group.windowStatus)}</td>
                                            <td>{group.model.wape === null ? "—" : `${formatNumber(language, group.model.wape * 100)}%`}</td>
                                            <td>{group.model.biasPercent === null ? "—" : `${formatNumber(language, group.model.biasPercent * 100)}%`}</td>
                                            <td>{group.skuIdentityModel.wape === null ? "—" : `${formatNumber(language, group.skuIdentityModel.wape * 100)}%`}</td>
                                            <td>{group.runRate28.wape === null ? "—" : `${formatNumber(language, group.runRate28.wape * 100)}%`}</td>
                                            <td>{group.seasonalNaive7.wape === null ? "—" : `${formatNumber(language, group.seasonalNaive7.wape * 100)}%`}</td>
                                            {globalBacktest.calendarIncluded && <td>{group.calendarModel?.wape === null || !group.calendarModel ? "—" : `${formatNumber(language, group.calendarModel.wape * 100)}%`}</td>}
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </ScrollTable>
                                </details>
                                <details className="history-details">
                                  <summary>{t("Demand-pattern scorecard")}</summary>
                                  <p>{t("Each outer window classifies every scored series using only sales from the preceding 56 consecutive complete sales days without stockout or promotion marks. Compare paired model, event-calendar and baseline scores by demand pattern; groups below the outer-window minimum are exploratory. This diagnostic never changes order proposals.")}</p>
                                  <p>{t("WAPE is weighted absolute percentage error; positive bias means over-forecast and negative bias means under-forecast.")}</p>
                                  <p className="history-scroll-hint">{t("Use arrows or scroll horizontally to compare every forecast metric. The demand pattern stays visible.")}</p>
                                  <ScrollTable language={language} className="model-diagnostics pattern-diagnostics">
                                    <table>
                                      <thead>
                                        <tr>
                                          <th>{t("Demand pattern")}</th>
                                          <th>{t("Series")}</th>
                                          <th>{t("Eligible outer windows")}</th>
                                          <th>{t("Window status")}</th>
                                          <th>{t("Pooled model WAPE")}</th>
                                          <th>{t("Pooled model bias")}</th>
                                          {globalBacktest.calendarIncluded && <th>{t("Calendar model WAPE")}</th>}
                                          {globalBacktest.calendarIncluded && <th>{t("Calendar model bias")}</th>}
                                          <th>{t("Run-rate WAPE")}</th>
                                          <th>{t("Seasonal-naive WAPE")}</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {globalBacktest.patternResults.map((group) => (
                                          <tr key={group.pattern}>
                                            <td>{t(group.pattern)}</td>
                                            <td>{number(group.seriesCount)}</td>
                                            <td>{number(group.eligibleOrigins)} / {number(globalBacktest.minimumOuterOrigins)}</td>
                                            <td>{forecastStatusLabel(group.windowStatus)}</td>
                                            <td>{group.model.wape === null ? "—" : `${formatNumber(language, group.model.wape * 100)}%`}</td>
                                            <td>{group.model.biasPercent === null ? "—" : `${formatNumber(language, group.model.biasPercent * 100)}%`}</td>
                                            {globalBacktest.calendarIncluded && <td>{group.calendarModel?.wape === null || !group.calendarModel ? "—" : `${formatNumber(language, group.calendarModel.wape * 100)}%`}</td>}
                                            {globalBacktest.calendarIncluded && <td>{group.calendarModel?.biasPercent === null || !group.calendarModel ? "—" : `${formatNumber(language, group.calendarModel.biasPercent * 100)}%`}</td>}
                                            <td>{group.runRate28.wape === null ? "—" : `${formatNumber(language, group.runRate28.wape * 100)}%`}</td>
                                            <td>{group.seasonalNaive7.wape === null ? "—" : `${formatNumber(language, group.seasonalNaive7.wape * 100)}%`}</td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </ScrollTable>
                                </details>
                              </>
                            )}
                          </div>
                        )}
                        {calendarPlaceboJob && (
                          <div className="forecast-results" aria-live="polite">
                            <h5>{t("Calendar placebo experiment")}</h5>
                            <p>{t("This fixed-seed experiment refits 19 shuffled event calendars on the same historical windows. It is a diagnostic falsification check, not causal evidence or an ordering input.")}</p>
                            <p>{t("Status")}: {t(calendarPlaceboJob.status)} · {number(calendarPlaceboJob.completedFits)} / {number(calendarPlaceboJob.totalFits)} {t("model fits")}{calendarPlaceboJob.currentOrigin ? ` · ${calendarPlaceboJob.currentOrigin}` : ""}{calendarPlaceboJob.currentVariant ? ` · ${t(calendarPlaceboJob.currentVariant)}${calendarPlaceboJob.currentPermutation ? ` · ${t("Shuffle")} ${number(calendarPlaceboJob.currentPermutation)}` : ""}` : ""}</p>
                            {["queued", "running"].includes(calendarPlaceboJob.status) && <button className="secondary" onClick={cancelCalendarPlacebo}>{t("Cancel experiment")}</button>}
                            {calendarPlaceboJob.error && <p className="forecast-error" role="alert">{t(calendarPlaceboJob.error)}</p>}
                            {calendarPlaceboJob.result && (
                              <>
                                <p>{t("Actual mean WAPE gain")}: {formatNumber(language, (calendarPlaceboJob.result.actualMeanUplift ?? 0) * 100)}% · {t("Empirical p-value")}: {calendarPlaceboJob.result.empiricalPValue === null ? "—" : formatNumber(language, calendarPlaceboJob.result.empiricalPValue)}</p>
                                <p>{t("Compared")}: {number(calendarPlaceboJob.result.outerOrigins)} {t("outer windows")} · {number(calendarPlaceboJob.result.permutationsScored)} / {number(calendarPlaceboJob.result.permutationsRequested)} {t("calendar shuffles")}. {t("A complete result is required; partial runs have no p-value.")}</p>
                              </>
                            )}
                          </div>
                        )}
                        {backtest && (
                          <div className="forecast-results">
                            <h5>{t("Candidate validation results")}</h5>
                            <p>{t("Proposals require clean history, a same-horizon backtest, fresh inventory and human review. A minimum backtest is not proof of accuracy; forecast calculations are not supplier orders.")}</p>
                            <p>{t("The final model is selected only from inner folds. Outer evaluation tests that selection procedure on later untouched windows and checks it against both baselines. Candidate rows are screening scores; proposal MAE and bias are inner-fold selection metrics. Weekly forecasts need eight outer windows; annual forecasts need enough windows to span a year.")}</p>
                            {backtest.residualProfile && (
                              <details className="history-details">
                                <summary>{t("Historical out-of-sample error profile")}</summary>
                                <p>{t("This summarizes selected-model forecast errors by horizon day and within-store velocity tier. It is not a prediction interval, coverage guarantee, or ordering input.")}</p>
                                <p>{t("Velocity tiers use per-origin terciles of trailing 56-day clean mean sales from all series with available pre-origin history. Future holdout values do not set the tiers; ties remain in the lower tier. Quantiles require at least 20 residual rows per tier and horizon day.")}</p>
                                <p>{t("Matched outer residual rows")}: {number(backtest.residualProfile.matchedResidualRows)} · {t("Unmatched rows")}: {number(backtest.residualProfile.unmatchedResidualRows)} · {t("Profile status")}: {t(backtest.residualProfile.status)}</p>
                                {backtest.residualProfile.rows.length > 0 ? (
                                  <>
                                  <p className="history-scroll-hint">{t("Use arrows or scroll horizontally to view all error metrics; velocity tier stays fixed.")}</p>
                                  <ScrollTable language={language} className="residual-profile-table">
                                    <table>
                                      <thead>
                                        <tr>
                                          <th>{t("Velocity tier")}</th>
                                          <th>{t("Forecast day")}</th>
                                          <th>{t("Residual rows")}</th>
                                          <th>{t("Series")}</th>
                                          <th>{t("Outer origins")}</th>
                                          <th>{t("Mean forecast error")}</th>
                                          <th>{t("P50 absolute error")}</th>
                                          <th>{t("P80 absolute error")}</th>
                                          <th>{t("P90 absolute error")}</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {backtest.residualProfile.rows.map((row) => (
                                          <tr key={`${row.tier}:${row.leadDay}`}>
                                            <td>{t(`${row.tier}-velocity`)}</td>
                                            <td>{number(row.leadDay)}</td>
                                            <td>{number(row.sampleCount)}{row.quantileStatus === "too-few-samples" ? ` · ${t("too-few-samples")}` : ""}</td>
                                            <td>{number(row.seriesCount)}</td>
                                            <td>{number(row.originCount)}</td>
                                            <td>{number(row.meanBias)}</td>
                                            <td>{number(row.p50AbsoluteError)}</td>
                                            <td>{number(row.p80AbsoluteError)}</td>
                                            <td>{number(row.p90AbsoluteError)}</td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </ScrollTable>
                                  </>
                                ) : (
                                  <p>{t("No matched out-of-sample residual profile is available.")}</p>
                                )}
                              </details>
                            )}
                            {backtest.residualProfile && (
                              <details className="history-details">
                                <summary>{t("Prequential upper-demand capture diagnostic")}</summary>
                                <p>{t("Each outer-origin upper demand uses the prior 80th percentile of signed under-forecast errors for the same selected model, store velocity tier and forecast day. The row floor counts prior and test origin dates; it is a display threshold, not a statistical guarantee. The pooled empirical profile is descriptive only and never changes order quantities.")} {t("Minimum prior and test origins")}: {number(backtest.residualProfile.minimumCalibrationOrigins)} / {number(backtest.residualProfile.minimumTestOrigins)}.</p>
                                {backtest.residualProfile.upperBoundRows.length > 0 ? (
                                  <ScrollTable language={language} className="residual-profile-table prequential-upper-table" scrollLabel="Upper-demand table scroll progress">
                                    <table>
                                      <thead>
                                        <tr>
                                          <th>{t("Model / velocity / day")}</th>
                                          <th>{t("Profile status")}</th>
                                          <th>{t("Minimum prior origins")}</th>
                                          <th>{t("Scored test origins")}</th>
                                          <th>{t("Test rows")}</th>
                                          <th>{t("Observed upper capture")}</th>
                                          <th>{t("Mean historical upper demand (units)")}</th>
                                          <th>{t("Series with at least five test origins")}</th>
                                          <th>{t("Per-series capture P10 / P50 / P90")}</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {backtest.residualProfile.upperBoundRows.map((row) => (
                                          <tr key={`${row.model}:${row.tier}:${row.leadDay}`}>
                                            <td className="prequential-series-cell"><strong>{forecastModelLabel(row.model)}</strong><span>{t(`${row.tier}-velocity`)}</span><small>{t("Forecast day")} {number(row.leadDay)}</small></td>
                                            <td>{t(row.status === "too-few-calibration-origins" ? "Too few calibration origins" : row.status === "too-few-test-origins" ? "Too few test origins" : "scored")}</td>
                                            <td>{number(row.calibrationOriginsMin)}</td>
                                            <td>{number(row.scoredTestOrigins)} / {number(row.candidateTestOrigins)}</td>
                                            <td>{number(row.testRows)}</td>
                                            <td>{row.observedCapture === null ? "—" : `${number(row.observedCapture * 100)}%`}</td>
                                            <td>{number(row.meanUpperDemand)}</td>
                                            <td>{number(row.perSkuCount)}</td>
                                            <td>{row.perSkuCaptureP10 === null ? "—" : `${number(row.perSkuCaptureP10 * 100)}% / ${number(row.perSkuCaptureP50! * 100)}% / ${number(row.perSkuCaptureP90! * 100)}%`}</td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </ScrollTable>
                                ) : (
                                  <p>{t("No prequential upper-demand rows are available for this history.")}</p>
                                )}
                              </details>
                            )}
                            {(backtest.residualProfile?.horizonUpperBoundRows?.length ?? 0) > 0 ? (
                              <details className="history-details">
                                <summary>{t("Cumulative horizon capture diagnostic")}</summary>
                                <p>{t("Full-horizon capture uses cumulative actual and forecast units for each complete outer window. Its 80th-percentile residual margin uses only earlier completed horizons for the same store, selected model and origin-local velocity tier. Incomplete or overlapping windows are excluded. SKU windows are pooled for calibration, so this is an empirical diagnostic, not a coverage guarantee or ordering input.")} {t("Minimum prior and test origins")}: {number(backtest.residualProfile.minimumCalibrationOrigins)} / {number(backtest.residualProfile.minimumTestOrigins)}.</p>
                                <p className="history-scroll-hint">{t("Use arrows or scroll horizontally to view all error metrics; velocity tier stays fixed.")}</p>
                                <ScrollTable language={language} className="residual-profile-table prequential-upper-table" scrollLabel={t("Cumulative horizon table scroll progress")}>
                                  <table>
                                    <thead>
                                      <tr>
                                        <th>{t("Model / velocity / forecast horizon")}</th>
                                        <th>{t("Profile status")}</th>
                                        <th>{t("Minimum prior origins")}</th>
                                        <th>{t("Scored test origins")}</th>
                                        <th>{t("Incomplete horizon windows")}</th>
                                        <th>{t("Complete test windows")}</th>
                                        <th>{t("Observed upper capture")}</th>
                                        <th>{t("Mean cumulative upper demand (units)")}</th>
                                        <th>{t("Series with at least five test origins")}</th>
                                        <th>{t("Per-series capture P10 / P50 / P90")}</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {backtest.residualProfile.horizonUpperBoundRows.map((row) => (
                                        <tr key={`${row.model}:${row.tier}:${row.horizonDays}`}>
                                          <td className="prequential-series-cell"><strong>{forecastModelLabel(row.model)}</strong><span>{t(`${row.tier}-velocity`)}</span><small>{number(row.horizonDays)} {t("days")}</small></td>
                                          <td>{t(row.status === "too-few-calibration-origins" ? "Too few calibration origins" : row.status === "too-few-test-origins" ? "Too few test origins" : "scored")}</td>
                                          <td>{number(row.calibrationOriginsMin)}</td>
                                          <td>{number(row.scoredTestOrigins)} / {number(row.candidateTestOrigins)}</td>
                                          <td>{number(row.incompleteWindows)}</td>
                                          <td>{number(row.testWindows)}</td>
                                          <td>{row.observedCapture === null ? "—" : `${number(row.observedCapture * 100)}%`}</td>
                                          <td>{number(row.meanUpperDemand)}</td>
                                          <td>{number(row.perSkuCount)}</td>
                                          <td>{row.perSkuCaptureP10 === null ? "—" : `${number(row.perSkuCaptureP10 * 100)}% / ${number(row.perSkuCaptureP50! * 100)}% / ${number(row.perSkuCaptureP90! * 100)}%`}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </ScrollTable>
                              </details>
                            ) : null}
                            {backtest.promotionProfile && (
                              <details className="history-details">
                                <summary>{t("Promotion exposure and uplift diagnostic")}</summary>
                                <div className="promotion-profile-note" role="note">
                                  <strong>{t("Interpretation")}</strong>
                                  <p>{t("This retrospective comparison groups adjacent flagged days into campaigns and requires observed clean boundaries plus 28 clean pre-event days. It compares a frozen prior rate with the configured generic uplift. The error comparison is descriptive, does not establish causal promotion lift or separate holiday effects, and never changes order quantities. Historical promotional price depth is not available, so discount-size response cannot be calibrated.")}</p>
                                </div>
                                <div className="promotion-profile-groups">
                                  <section className="promotion-profile-group">
                                    <h4>{t("Campaign support")}</h4>
                                    <p>{t("Profile status")}: {t(backtest.promotionProfile.status)} · {t("Known promotion days")}: {number(backtest.promotionProfile.promotionDays)} · {t("Candidate campaigns")}: {number(backtest.promotionProfile.candidateEvents)} · {t("Complete campaigns")}: {number(backtest.promotionProfile.completeEvents)} · {t("Eligible campaigns")}: {number(backtest.promotionProfile.eligibleEvents)} · {t("Scored event days")}: {number(backtest.promotionProfile.scoredEventDays)}</p>
                                  </section>
                                  <section className="promotion-profile-group">
                                    <h4>{t("Exclusion reasons")}</h4>
                                    <p>{t("Excluded campaigns")}: {number(backtest.promotionProfile.excludedEvents)} · {t("Unobserved or gapped campaign boundary")}: {number(backtest.promotionProfile.excludedByReason["censored-campaign-boundary"])} · {t("Stockout or unknown campaign flags")}: {number(backtest.promotionProfile.excludedByReason["unclean-campaign-days"])} · {t("Incomplete clean pre-event history")}: {number(backtest.promotionProfile.excludedByReason["insufficient-clean-prehistory"])}</p>
                                  </section>
                                </div>
                                <p>{t("Product series with promotion history")}: {number(backtest.promotionProfile.seriesWithPromotion)} · {t("Detailed product series shown")}: {number(backtest.promotionProfile.shownSeries)} / {number(backtest.promotionProfile.seriesWithPromotion)}{backtest.promotionProfile.rowsTruncated ? ` · ${t("Showing up to 500 product series, ordered by campaign count.")}` : ""}</p>
                                {backtest.promotionProfile.eligibleEvents > 0 && (
                                  <section className="promotion-profile-group promotion-profile-comparison">
                                    <h4>{t("Retrospective error comparison")}</h4>
                                    <div className="promotion-profile-metrics">
                                      <p>{t("Mean frozen pre-event demand")}<strong>{number(backtest.promotionProfile.meanPreEventUnitsPerDay)} {t("units/day")}</strong></p>
                                      <p>{t("No-uplift MAE/day")}<strong>{number(backtest.promotionProfile.noUplift?.maePerDay ?? null)}</strong></p>
                                      <p>{t("No-uplift bias/day")}<strong>{number(backtest.promotionProfile.noUplift?.biasPerDay ?? null)}</strong></p>
                                      <p>{t("Configured uplift")}<strong>{number(backtest.promotionProfile.upliftFactor)}×</strong></p>
                                      <p>{t("Generic-uplift MAE/day")}<strong>{number(backtest.promotionProfile.genericUplift?.maePerDay ?? null)}</strong></p>
                                      <p>{t("Generic-uplift bias/day")}<strong>{number(backtest.promotionProfile.genericUplift?.biasPerDay ?? null)}</strong></p>
                                      <p>{t("MAE difference (uplift minus baseline)")}<strong>{number(backtest.promotionProfile.maeDifference)}</strong></p>
                                    </div>
                                  </section>
                                )}
                                {backtest.promotionProfile.rows.length > 0 ? (
                                  <>
                                    <p className="history-scroll-hint">{t("Use arrows or scroll horizontally to compare store / SKU event support and see the full metric labels; SKU stays pinned.")}</p>
                                    <ScrollTable language={language} className="promotion-profile-table">
                                      <table>
                                        <thead>
                                          <tr>
                                            <th>{t("SKU")}</th>
                                            <th>{t("Promotion days")}</th>
                                            <th>{t("Candidate campaigns")}</th>
                                            <th>{t("Eligible campaigns")}</th>
                                            <th>{t("Excluded campaigns")}</th>
                                            <th>{t("No-uplift MAE/day")}</th>
                                            <th>{t("Generic-uplift MAE/day")}</th>
                                            <th>{t("MAE difference (uplift minus baseline)")}</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {backtest.promotionProfile.rows.map((row) => (
                                            <tr key={`${row.store}:${row.sku}`}>
                                              <td>{row.sku}</td>
                                              <td>{number(row.promotionDays)}</td>
                                              <td>{number(row.candidateEvents)}</td>
                                              <td>{number(row.eligibleEvents)}</td>
                                              <td>{number(row.excludedEvents)}</td>
                                              <td>{number(row.noUplift?.maePerDay ?? null)}</td>
                                              <td>{number(row.genericUplift?.maePerDay ?? null)}</td>
                                              <td>{number(row.maeDifference)}</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </ScrollTable>
                                  </>
                                ) : (
                                  <p>{t("No promotion days are available in the selected store history.")}</p>
                                )}
                              </details>
                            )}
                            <p>
                              {number(backtest.shownSeries)} / {number(backtest.totalSeries)} {t("store / SKU series")} · {backtest.horizonDays} {t("days per holdout")}
                            </p>
                            <div className="forecast-review-controls">
                              <label>
                                {t("Filter by SKU")}
                                <input
                                  aria-label={t("Filter by SKU")}
                                  type="search"
                                  value={forecastSkuFilter}
                                  onChange={(event) => {
                                    setForecastSkuFilter(event.target.value);
                                    setForecastPage(0);
                                  }}
                                />
                              </label>
                              <div className="forecast-page-controls" aria-label={t("Forecast result pages")}>
                                <button
                                  className="secondary"
                                  disabled={forecastPage === 0}
                                  onClick={() => setForecastPage((current) => Math.max(0, current - 1))}
                                >
                                  {t("Previous page")}
                                </button>
                                <span>{t("Page")} {forecastPage + 1} / {forecastPageCount} · {number(filteredForecastResults.length)} {t("matching SKUs")}</span>
                                <button
                                  className="secondary"
                                  disabled={forecastPage + 1 >= forecastPageCount}
                                  onClick={() => setForecastPage((current) => Math.min(forecastPageCount - 1, current + 1))}
                                >
                                  {t("Next page")}
                                </button>
                              </div>
                            </div>
                            <p className="history-scroll-hint">
                              {t("Scroll horizontally to view every column; SKU stays pinned.")}
                            </p>
                            <ScrollTable language={language}>
                              <table className="forecast-validation-table">
                                <thead>
                                  <tr>
                                    <th>{t("SKU")}</th>
                                    <th>{t("Validation status")}</th>
                                    <th>{t("Model")}</th>
                                    <th>{t("Clean origins")}</th>
                                    <th>{t("MAE (units/day)")}</th>
                                    <th>{t("RMSE (units/day)")}</th>
                                    <th>{t("Bias (units/day)")}</th>
                                    <th>{t("Horizon MAE (units/order window)")}</th>
                                    <th>{t("Horizon RMSE (units/order window)")}</th>
                                    <th>{t("Horizon bias (units/order window)")}</th>
                                    <th>{t("Outer selection origins")}</th>
                                    <th>{t("Outer selection horizon MAE")}</th>
                                    <th>{t("Outer selection horizon RMSE")}</th>
                                    <th>{t("Outer selection horizon bias")}</th>
                                    <th>{t("Outer run-rate baseline MAE")}</th>
                                    <th>{t("Outer seasonal-naive baseline MAE")}</th>
                                    <th>{t("Missing dates")}</th>
                                    <th>{t("Unknown flag days")}</th>
                                    <th>{t("Stockout days")}</th>
                                    <th>{t("Promotion days")}</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {visibleForecastResults
                                    .flatMap((result) =>
                                      result.scores.map((score) => (
                                        <tr key={`${result.sku}:${score.model}`}>
                                          <td>{result.sku}</td>
                                          <td>{forecastStatusLabel(result.status)}</td>
                                          <td>{forecastModelLabel(score.model)}</td>
                                          <td>{number(score.origins)} / {number(result.minimumOrigins)}</td>
                                          <td>{number(score.mae)}</td>
                                          <td>{number(score.rmse)}</td>
                                          <td>{number(score.bias)}</td>
                                          <td>{number(score.horizonMae)}</td>
                                          <td>{number(score.horizonRmse)}</td>
                                          <td>{number(score.horizonBias)}</td>
                                          <td>{number(result.selectionEvaluation.origins)} / {number(result.selectionEvaluation.minimumOrigins)}</td>
                                          <td>{number(result.selectionEvaluation.horizonMae)}</td>
                                          <td>{number(result.selectionEvaluation.horizonRmse)}</td>
                                          <td>{number(result.selectionEvaluation.horizonBias)}</td>
                                          <td>{number(result.selectionEvaluation.runRateHorizonMae)}</td>
                                          <td>{number(result.selectionEvaluation.seasonalNaiveHorizonMae)}</td>
                                          <td>{number(result.missingDays)}</td>
                                          <td>{number(result.unknownFlagDays)}</td>
                                          <td>{number(result.stockoutDays)}</td>
                                          <td>{number(result.promotionDays)}</td>
                                        </tr>
                                      )),
                                    )}
                                </tbody>
                              </table>
                            </ScrollTable>
                            <h5>{t("Nested ETS-family evaluation")}</h5>
                            <p>{t("The fixed ETS settings are scored on common inner folds and are eligible for nested order-model selection. This separate family evaluation selects an ETS setting using only earlier inner folds, then compares it with paired baselines on the untouched outer windows. Any ETS order proposal must still pass the same outer accuracy and bias gates.")}</p>
                            <ScrollTable language={language}>
                              <table className="forecast-validation-table">
                                <thead>
                                  <tr>
                                    <th>{t("SKU")}</th>
                                    <th>{t("Validation status")}</th>
                                    <th>{t("Outer windows")}</th>
                                    <th>{t("ETS settings selected")}</th>
                                    <th>{t("Nested ETS horizon MAE")}</th>
                                    <th>{t("Nested ETS horizon bias")}</th>
                                    <th>{t("Paired run-rate baseline MAE")}</th>
                                    <th>{t("Paired seasonal-naive baseline MAE")}</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {visibleForecastResults.map((result) => {
                                    const evaluation = result.etsFamilyEvaluation;
                                    return (
                                      <tr key={`${result.sku}:ets-family` }>
                                        <td>{result.sku}</td>
                                        <td>{forecastStatusLabel(evaluation.status)}</td>
                                        <td>{number(evaluation.origins)} / {number(evaluation.minimumOrigins)}</td>
                                        <td>{evaluation.selectedModels.map(({ model, origins }) => `${forecastModelLabel(model)} × ${number(origins)}`).join(" · ") || "—"}</td>
                                        <td>{number(evaluation.horizonMae)}</td>
                                        <td>{number(evaluation.horizonBias)}</td>
                                        <td>{number(evaluation.runRateHorizonMae)}</td>
                                        <td>{number(evaluation.seasonalNaiveHorizonMae)}</td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </ScrollTable>
                            <h5>{t("Forecast-based order proposals")}</h5>
                            <p>{t("Suggested cases subtract on-hand and in-transit units, then apply the recorded case pack, MOQ and increment. Review every proposal before use.")}</p>
                            <p>{t("Withheld rows have no suggested order quantity. Their full reason appears beside the status and in the final evidence column. These are conditional review proposals, not supplier orders.")}</p>
                            <div className="forecast-plan-list" aria-label={t("Forecast-based order proposals")}>
                              {visibleForecastPlans.map((plan) => {
                                const metricEntries: Array<[string, string | null]> = [
                                  ["Selected model", forecastModelLabel(plan.model)],
                                  ["Clean origins", String(plan.origins)],
                                  ["On hand", plan.onHand === null ? null : number(plan.onHand)],
                                  ["In transit", plan.inTransit === null ? null : number(plan.inTransit)],
                                  ["Pre-order arrival shortage (units)", plan.preOrderArrivalShortageUnits === null ? null : number(plan.preOrderArrivalShortageUnits)],
                                  ["Shortage units", plan.shortageUnits === null ? null : number(plan.shortageUnits)],
                                  ["Case pack (units)", plan.casePack === null ? null : number(plan.casePack)],
                                  ["MOQ (cases)", plan.moq === null ? null : number(plan.moq)],
                                  ["Case increment", plan.increment === null ? null : number(plan.increment)],
                                  ["Inner-fold selection origins", String(plan.origins)],
                                  ["Inner-fold selection horizon MAE (units/order window)", plan.mae === null ? null : number(plan.mae)],
                                  ["Inner-fold selection horizon bias (units/order window)", plan.bias === null ? null : number(plan.bias)],
                                ];
                                const metrics = metricEntries.filter(
                                  (entry): entry is [string, string] => entry[1] !== null,
                                );
                                return (
                                <article className={`forecast-plan-card ${plan.status}`} key={`${plan.store}:${plan.sku}:summary`}>
                                  <header>
                                    <strong>{plan.sku}</strong>
                                    <span className={`forecast-plan-status ${plan.status}`}>
                                      {plan.status === "ready" ? t("Ready for human review") : t("withheld")}
                                    </span>
                                  </header>
                                  {plan.status === "ready" ? (
                                    <p className="forecast-plan-order">
                                      <strong>{t("Suggested order:")}{language === "zh-CN" ? "" : " "}{number(plan.cases)} {t("cases")}</strong>
                                      <span>{number(plan.forecastUnits)} {t("Forecast demand (units)")} / {number(plan.horizonDays)} {t("days")}</span>
                                    </p>
                                  ) : (
                                    <p className="forecast-plan-withheld">
                                      {t("No order quantity is suggested.")} {plan.withheldReason ? t(plan.withheldReason) : ""}
                                    </p>
                                  )}
                                  {plan.status === "ready" && (
                                    <p className="forecast-plan-review">
                                      <strong>{t("Human review required before saving a draft.")}</strong>
                                    </p>
                                  )}
                                  <section className="forecast-risk-scenario" aria-label={t("Optional high-demand scenario (empirical P80)")}>
                                    <strong>{t("Optional high-demand scenario (empirical P80)")}</strong>
                                    <p>{t("This pooled empirical scenario uses completed past horizons; it is not a service-level guarantee and does not change base cases.")}</p>
                                    {plan.demandRiskScenario.status === "ready" ? (
                                      <p>
                                        {t("Scenario order:")} {number(plan.demandRiskScenario.cases)} {t("cases")} · {t("Scenario demand (units)")}: {number(plan.demandRiskScenario.forecastUnits)} · {t("Added demand margin (units)")}: {number(plan.demandRiskScenario.marginUnits)}.
                                        <small> {t("Calibration support")}: {number(plan.demandRiskScenario.calibrationOrigins)} {t("calibration origins")}, {number(plan.demandRiskScenario.calibrationWindows)} {t("calibration windows")} · {t("Held-out capture")}: {plan.demandRiskScenario.holdoutCapture === null ? "—" : `${number(Math.round(plan.demandRiskScenario.holdoutCapture * 100))}%`}.</small>
                                      </p>
                                    ) : (
                                      <p className="forecast-plan-withheld">{t("Scenario withheld.")} {plan.demandRiskScenario.reason ? t(plan.demandRiskScenario.reason) : ""}</p>
                                    )}
                                  </section>
                                  <section className="forecast-calendar-scenario" aria-label={t("Optional event-calendar order scenario")}>
                                    <strong>{t("Optional event-calendar order scenario")}</strong>
                                    <p>{t("This scenario uses earlier out-of-fold errors for matching store event types. It is gated by later event-day holdouts and does not change base cases.")}</p>
                                    {plan.calendarEventScenario.status === "ready" ? (
                                      <p>
                                        {t("Scenario order:")} {number(plan.calendarEventScenario.cases)} {t("cases")} · {t("Scenario demand (units)")}: {number(plan.calendarEventScenario.forecastUnits)} · {t("Added event demand (units)")}: {number(plan.calendarEventScenario.addedDemandUnits)}.
                                        <small> {t("Event types:")} {plan.calendarEventScenario.eventTypes.join(", ")} · {t("Event days:")} {number(plan.calendarEventScenario.eventDays)} · {t("Event calibration")}: {number(plan.calendarEventScenario.calibrationRows)} {t("rows")} / {number(plan.calendarEventScenario.calibrationOrigins)} {t("origins")} · {t("Event holdout")}: {number(plan.calendarEventScenario.holdoutRows)} {t("rows")} / {number(plan.calendarEventScenario.holdoutOrigins)} {t("origins")}.</small>
                                      </p>
                                    ) : (
                                      <p className="forecast-plan-withheld">{t("Event scenario withheld.")} {plan.calendarEventScenario.reason ? t(plan.calendarEventScenario.reason) : ""}</p>
                                    )}
                                  </section>
                                  <dl>
                                    {metrics.map(([label, value]) => (
                                      <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>
                                    ))}
                                  </dl>
                                </article>
                                );
                              })}
                            </div>
                            <p className="history-scroll-hint">
                              {t("Use the previous and next column buttons or scroll horizontally; SKU stays pinned.")}
                            </p>
                            <ScrollTable language={language}>
                              <table className="forecast-order-table">
                                <thead>
                                  <tr>
                                    <th>{t("SKU")}</th>
                                    <th>{t("Forecast status")}</th>
                                    <th>{t("Selected model")}</th>
                                    <th>{t("Selected seasonal cycle")}</th>
                                    <th>{t("Clean origins")}</th>
                                    <th>{t("Forecast demand (units)")}</th>
                                    <th>{t("On hand")}</th>
                                    <th>{t("In transit")}</th>
                                    <th>{t("Shortage units")}</th>
                                    <th>{t("Case pack (units)")}</th>
                                    <th>{t("MOQ (cases)")}</th>
                                    <th>{t("Case increment")}</th>
                                    <th>{t("Order cases")}</th>
                                    <th>{t("Pre-order arrival shortage (units)")}</th>
                                    <th>{t("Inner-fold selection horizon MAE (units/order window)")}</th>
                                    <th>{t("Inner-fold selection horizon bias (units/order window)")}</th>
                                    <th>{t("Reason / evidence")}</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {visibleForecastPlans.map((plan) => (
                                    <tr key={`${plan.store}:${plan.sku}`}>
                                      <td>{plan.sku}</td>
                                      <td>
                                        <strong>
                                          {plan.status === "ready"
                                            ? t("Ready for human review")
                                            : t("withheld")}
                                        </strong>
                                        {plan.status === "withheld" && plan.withheldReason && (
                                          <small className="withheld-reason">
                                            {t("No order quantity is suggested.")} {t(plan.withheldReason)}
                                          </small>
                                        )}
                                      </td>
                                      <td>{forecastModelLabel(plan.model)}</td>
                                      <td>{plan.seasonalPeriodDays === 7 ? t("Weekly (7 days)") : plan.seasonalPeriodDays === 365 ? t("Annual (365 days)") : "—"}</td>
                                      <td>{number(plan.origins)}</td>
                                      <td>{number(plan.forecastUnits)}</td>
                                      <td>{number(plan.onHand)}</td>
                                      <td>{number(plan.inTransit)}</td>
                                      <td>{number(plan.shortageUnits)}</td>
                                      <td>{number(plan.casePack)}</td>
                                      <td>{number(plan.moq)}</td>
                                      <td>{number(plan.increment)}</td>
                                      <td>{number(plan.cases)}</td>
                                      <td>{number(plan.preOrderArrivalShortageUnits)}</td>
                                      <td>{number(plan.mae)}</td>
                                      <td>{number(plan.bias)}</td>
                                      <td>{plan.withheldReason ? t(plan.withheldReason) : t("Human review required before saving a draft.")}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </ScrollTable>
                            <h5>{t("Inventory SKUs without dated sales history")}</h5>
                            <p>{t("Absence of dated sales rows does not mean zero demand. This audit lists current inventory SKUs that have no matching store/SKU sales history; quantities remain withheld pending evidence.")}</p>
                            <p>
                              {t("Inventory SKUs without dated sales")}: {number(backtest.historyCoverage.noHistorySkuCount)} / {number(backtest.historyCoverage.inventorySkuCount)}
                              {" · "}{t("SKUs with at least one dated sales row")}: {number(backtest.historyCoverage.historySkuCount)}
                              {backtest.historyCoverage.rowsTruncated && ` ${t("Showing the first 50 SKUs.")}`}
                            </p>
                            <ScrollTable language={language} className="forecast-history-coverage-table">
                              <table>
                                <thead>
                                  <tr>
                                    <th>{t("SKU")}</th>
                                    <th>{t("Name")}</th>
                                    <th>{t("Category")}</th>
                                    <th>{t("Forecast status")}</th>
                                    <th>{t("On hand")}</th>
                                    <th>{t("In transit")}</th>
                                    <th>{t("Inventory as of")}</th>
                                    <th>{t("Inventory row status")}</th>
                                    <th>{t("Inventory rows")}</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {backtest.historyCoverage.noHistoryRows.length ? (
                                    backtest.historyCoverage.noHistoryRows.map((row) => (
                                      <tr key={`${backtest.store}:${row.sku}`}>
                                        <td>{row.sku}</td>
                                        <td>{row.name}</td>
                                        <td>{row.category}</td>
                                        <td>{t("No recorded sales history")}</td>
                                        <td>{number(row.onHand)}</td>
                                        <td>{number(row.inTransit)}</td>
                                        <td>{row.inventoryAsOf ?? "—"}</td>
                                        <td>{t(row.inventoryStatus)}</td>
                                        <td>{number(row.inventoryRowCount)}</td>
                                      </tr>
                                    ))
                                  ) : (
                                    <tr><td colSpan={9}>{t("All current inventory SKUs have at least one dated sales row.")}</td></tr>
                                  )}
                                </tbody>
                              </table>
                            </ScrollTable>
                          </div>
                        )}
                        <details className="history-details">
                          <summary>{t("View store / SKU details")}</summary>
                          <p className="history-scroll-hint">
                            {t("Scroll horizontally to view every column; store / product stays pinned.")}
                          </p>
                          <ScrollTable language={language}>
                            <table>
                              <thead>
                                <tr>
                                  <th>{t("Store / product")}</th>
                                  <th>{t("Observed date range")}</th>
                                  <th>{t("Rows")}</th>
                                  <th>{t("Units")}</th>
                                  <th>{t("Units per recorded date")}</th>
                                  <th>{t("Reported-date coverage")}</th>
                                  <th>{t("Clean-date coverage")}</th>
                                  <th>{t("Recent 28-day change")}</th>
                                  <th>{t("Demand pattern")}</th>
                                  <th>{t("Pattern window")}</th>
                                  <th>{t("ADI")}</th>
                                  <th>{t("CV²")}</th>
                                  <th>{t("Weekday peak")}</th>
                                  <th>{t("Annual peak month")}</th>
                                  <th>{t("Seasonal indices")}</th>
                                  <th>{t("Stockout flags")}</th>
                                  <th>{t("Promotion flags")}</th>
                                </tr>
                              </thead>
                              <tbody>
                                {historyAnalytics.seriesRows.slice(0, 50).map((row) => {
                                  const weekdayLabels = Array.from({ length: 7 }, (_, weekday) =>
                                    new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : "en-CA", {
                                      weekday: "short",
                                      timeZone: "UTC",
                                    }).format(new Date(Date.UTC(2024, 0, 7 + weekday))),
                                  );
                                  const monthLabels = Array.from({ length: 12 }, (_, month) =>
                                    new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : "en-CA", {
                                      month: "short",
                                      timeZone: "UTC",
                                    }).format(new Date(Date.UTC(2024, month, 1))),
                                  );
                                  const peak = (indices: Array<number | null>) => {
                                    const observed = indices.filter((value): value is number => value !== null);
                                    if (!observed.length || Math.max(...observed) - Math.min(...observed) < 1e-9)
                                      return null;
                                    return indices.reduce<{
                                    index: number;
                                    value: number;
                                  } | null>((best, value, index) =>
                                    value === null || (best !== null && best.value >= value)
                                      ? best
                                      : { index, value }, null);
                                  };
                                  const weekdayPeak = peak(row.weeklyIndices);
                                  const annualPeak = peak(row.annualIndices);
                                  return (
                                    <tr key={`${row.store}:${row.sku}`}>
                                      <td>{row.store} · {row.name} ({row.sku})</td>
                                      <td>{row.from} → {row.to}</td>
                                      <td>{number(row.rows)}</td>
                                      <td>{number(row.units)}</td>
                                      <td>{number(row.units / row.rows)}</td>
                                      <td>{formatNumber(language, row.coveragePercent * 100)}%</td>
                                      <td>{formatNumber(language, row.cleanCoveragePercent * 100)}%</td>
                                      <td>{row.recentChangePercent === null
                                        ? t(row.recentTrendStatus)
                                        : `${row.recentChangePercent >= 0 ? "+" : ""}${formatNumber(language, row.recentChangePercent * 100)}%`}</td>
                                      <td>{t(row.pattern)}</td>
                                      <td>{row.patternFrom && row.patternTo
                                        ? `${row.patternFrom} → ${row.patternTo} · ${number(row.patternDays)} ${t("days")}`
                                        : forecastStatusLabel("insufficient-clean-history")}</td>
                                      <td>{number(row.adi)}</td>
                                      <td>{number(row.cv2)}</td>
                                      <td>{weekdayPeak
                                        ? `${weekdayLabels[weekdayPeak.index]} · ${formatNumber(language, weekdayPeak.value)}×`
                                        : "—"}</td>
                                      <td>{annualPeak
                                        ? `${monthLabels[annualPeak.index]} · ${formatNumber(language, annualPeak.value)}×`
                                        : "—"}</td>
                                      <td>
                                        <details>
                                          <summary>{t("View indices")}</summary>
                                          <small>{t("Weekly")}: {row.weeklyIndices.map((value, index) =>
                                            `${weekdayLabels[index]} ${value === null ? "—" : `${formatNumber(language, value)}×`}`,
                                          ).join(" · ")}</small>
                                          <small>{t("Annual")}: {row.annualIndices.map((value, index) =>
                                            `${monthLabels[index]} ${value === null ? "—" : `${formatNumber(language, value)}×`}`,
                                          ).join(" · ")}</small>
                                          {row.annualFrom && row.annualTo && <small>{t("Annual index window")}: {row.annualFrom} → {row.annualTo}</small>}
                                        </details>
                                      </td>
                                      <td>{number(row.stockoutDays)} / {number(row.stockoutKnown)}</td>
                                      <td>{number(row.promotionDays)} / {number(row.promotionKnown)}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </ScrollTable>
                        </details>
                        {historyAnalytics.series > 50 && (
                          <small>{t("Showing the 50 highest-volume store / SKU series.")}</small>
                        )}
                      </div>
                    )}
                    {dataset.warnings.map((w, i) => (
                      <p key={i}>{t(w)}</p>
                    ))}
                  </div>
                )}
                <div className="schema-note">
                  <strong>{t("Minimum header guide")}</strong>
                  <p>
                    {t(
                      "Product ID, Store, Inventory, 2 Week Sales, Report Date. Quantities also need 3 Month Sales, On Order, Units Per Case, Minimum Cases and Case Increment. Price reports need Product ID, Regular Price and Report Date. Historical sales need Sales Date, Product ID, Store and Units Sold; blank sales are not treated as zero.",
                    )}
                    <br />
                    {t("Dates:")} <code className="date-format">YYYY-MM-DD</code>
                  </p>
                  <p>{t("Optional event calendars use Store, Calendar Available From, Coverage From, Coverage To, Coverage Complete, Event Date and Event Type. Each snapshot must declare complete coverage; do not backdate its availability. Blank event fields declare a covered date range with no event.")}</p>
                  <p>{t("Assortment snapshots are point-in-time catalogs. Mark coverage complete only when every active SKU for that store and date is included; missing SKUs in incomplete snapshots remain unknown. These records support future launch analytics and do not change order quantities.")}</p>
                </div>
                {error && (
                  <div className="data-warning" role="alert">
                    {translateError(language, error)}
                  </div>
                )}
                <small className="muted modal-status-note">
                  {t(
                    "Imports replace the active bundle and clear previous drafts. Validation failure preserves it.",
                  )}
                </small>
                <div className="modal-footer">
                  <button
                    className="primary"
                    disabled={
                      busy || agentBusy || inspecting || !inspection?.canImport ||
                      (inspection.files.some((file) => file.ocr) && !reviewedOcr)
                    }
                    onClick={importReports}
                  >
                    {busy ? (
                      <LoaderCircle size={16} className="spin" />
                    ) : (
                      <Upload size={16} />
                    )}{" "}
                    {t(
                      inspection?.missing.length
                        ? "Import available reports"
                        : "Import checked reports",
                    )}
                  </button>
                </div>
              </>
            ) : modal === "rules" ? (
              <>
                <p className="muted">
                  {t(
                    "These are proposed pilot rules, not confirmed customer policy. A rule change creates new evidence IDs; review draft decisions again.",
                  )}
                </p>
                <div className="rules-grid">
                  {(
                    [
                      "coverage",
                      "lead",
                      "safety",
                      "recentWeight",
                      "uplift",
                      "maxAge",
                    ] as const
                  ).map((k, i) => (
                    <label key={k}>
                      {
                        [
                          t("Coverage days"),
                          t("Supplier lead days"),
                          t("Safety days"),
                          t("Two-week sales weight"),
                          t("LTO demand uplift"),
                          t("Maximum report age (days)"),
                        ][i]
                      }
                      <input
                        aria-label={t(k)}
                        type="number"
                        min={
                          k === "recentWeight"
                            ? 0
                            : k === "uplift"
                              ? 1
                              : k === "lead" || k === "safety"
                                ? 0
                                : 1
                        }
                        max={
                          k === "recentWeight"
                            ? 1
                            : k === "uplift"
                              ? 3
                              : k === "coverage"
                                ? 60
                                : 30
                        }
                        step={k === "recentWeight" || k === "uplift" ? 0.05 : 1}
                        value={settings[k]}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            [k]: Number(e.target.value),
                          })
                        }
                      />
                      <small>
                        {
                          [
                            t("Additional stock coverage after lead time"),
                            t("Lead time is added to the target"),
                            t("Safety stock expressed in demand days"),
                            t("Remaining weight uses 3mo sales / 90 days"),
                            t("Proposed scenario multiplier, not a forecast"),
                            t("Older critical records withhold quantities"),
                          ][i]
                        }
                      </small>
                    </label>
                  ))}
                </div>
                <div className="schema-note">
                  {t(
                    "Retail multipack sizes do not establish wholesale units per case. Missing pack / MOQ / sales / transit data withholds precise quantities. Donors retain the same lead + coverage + safety reserve; their inbound stock is excluded.",
                  )}
                </div>
                <div className="modal-footer">
                  <button
                    className="secondary"
                    onClick={() => {
                      setSettings(defaults);
                      setScenario(defaults.coverage);
                    }}
                  >
                    {t("Restore proposed defaults")}
                  </button>
                  <button
                    className="primary"
                    onClick={() => {
                      setScenario(settings.coverage);
                      setModal(null);
                    }}
                  >
                    {t("Return to workspace ")}
                    <ArrowRight size={15} />
                  </button>
                </div>
              </>
            ) : modal === "reset" ? (
              <>
                <p>
                  {t(
                    "Remove the active reports and draft decisions from this workspace. Uploaded source files on your computer are untouched.",
                  )}
                </p>
                <div className="modal-footer">
                  <button className="secondary" onClick={() => setModal(null)}>
                    {t("Keep workspace")}
                  </button>
                  <button
                    className="danger"
                    disabled={busy || agentBusy}
                    onClick={() =>
                      task(async () => {
                        const s = await (await api("reset", {})).json();
                        setDataset(null);
                        setHistoryAnalytics(s.historyAnalytics ?? analyzeDemandHistory([]));
                        setHistoryStores(s.historyStores ?? []);
                        setDecisions({});
                        setRows([]);
                        setModal(null);
                        setNotice("Workspace reset.");
                      })
                    }
                  >
                    {t("Reset reports & drafts")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="muted">
                  {t(
                    "Upload reports for your stores, then review each product.",
                  )}
                </p>
                <ol className="guide-list">
                  <li>
                    {t(
                      "Inspect suggested cases and the demand, shortage and rounding steps.",
                    )}
                  </li>
                  <li>
                    {t(
                      "Check other stores and donor reserves before proposing a transfer.",
                    )}
                  </li>
                  <li>
                    {t(
                      "Use separate regular and LTO lists. Unconfirmed dates never become a confirmed promotion schedule.",
                    )}
                  </li>
                  <li>
                    {t(
                      "An AI service connection is required. Data blockers are diagnosed automatically after connection and separate report permissions are enabled.",
                    )}
                  </li>
                  <li>
                    {t(
                      "Save human-reviewed draft decisions, then export the CSV for a final supplier-system check.",
                    )}
                  </li>
                </ol>
                <div className="schema-note">
                  {t(
                    "Local, single-user ordering workspace. Reports provide the product data; a person reviews and exports each draft. No supplier orders are submitted.",
                  )}
                </div>
                <a
                  href="https://github.com/stancsz/liquor-ordering-poc"
                  target="_blank"
                  rel="noreferrer"
                  className="doc-link"
                >
                  {t("Product scope, schemas & delivery documentation")}{" "}
                  <ArrowUpRight size={16} />
                </a>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
const orderingReactHost = document.createElement("div");
orderingReactHost.className = "ordering-react-host";
const orderingPageRoot = SdkView({
  className: "ordering-page-host",
  children: orderingReactHost,
});
const orderingPage = definePage({
  title: {
    en: "Cellar · Ordering workspace",
    "zh-CN": "Cellar · 订货工作台",
  },
  render: () => orderingPageRoot,
  onLoad: ({ appId, pageId }) => {
    document.documentElement.dataset.miniapp = appId;
    document.documentElement.dataset.miniappPage = pageId;
  },
  onShow: ({ appId, pageId }) => {
    document.documentElement.dataset.miniapp = appId;
    document.documentElement.dataset.miniappPage = pageId;
    postToHost({ type: "lile:miniapp-lifecycle", appId, pageId, event: "show" });
  },
  onHide: ({ appId, pageId }) => {
    postToHost({ type: "lile:miniapp-lifecycle", appId, pageId, event: "hide" });
  },
  onUnload: ({ appId, pageId }) => {
    postToHost({ type: "lile:miniapp-lifecycle", appId, pageId, event: "unload" });
    delete document.documentElement.dataset.miniapp;
    delete document.documentElement.dataset.miniappPage;
  },
});
const orderingApp = defineApp({
  id: "ordering",
  pages: { ordering: orderingPage },
  initialPage: "ordering",
});
const unmountOrderingApp = mountApp(orderingApp, {
  root: document.getElementById("root")!,
});
const reactRoot = createRoot(orderingReactHost);
reactRoot.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
window.addEventListener(
  "pagehide",
  () => {
    reactRoot.unmount();
    unmountOrderingApp();
  },
  { once: true },
);
