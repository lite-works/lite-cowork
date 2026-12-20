import {ReportFiles, selectionError} from "./ReportFiles";
import { confirmAction } from "./confirmAction";
import { SkillIcon, Skills } from "./Skills";
import { EditorLanguage, initialLanguage, useEditorText, type Lang } from "./viewers/language";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Maximize2,
  Minimize2,
  KeyRound,
  Brain,
  FilePlus2,
  FileSpreadsheet,
  Presentation,
  FileCode2,
  LayoutGrid,
  Check,
  ChevronDown,
  ChevronRight,
  Mic,
  PanelLeft,
  RefreshCw,
  FileText,
  Folder,
  FolderOpen,
  History,
  Languages,
  LoaderCircle,
  Menu,
  SquarePen,
  Moon,
  Paperclip,
  ArrowLeft,
  Plus,
  Search,
  ArrowUp,
  Settings2,
  ShieldCheck,
  Blocks,
  Bot,
  Square,
  Sun,
  Wrench,
  X,
} from "lucide-react";
import { ApiError, api } from "./api";
import { ProviderSettings, type SettingsStatus } from "./ProviderSettings";
import {
  defaultProviderConfig,
  engineForProvider,
  enginesForProvider,
  normalizeProviderConfig,
  submittedConfig,
  STANDARD_OPENROUTER_BASE,
  type ProviderConfig,
} from "./provider";
import "./start.css";
import { TaskUsage } from "./TaskUsage";
import type { AppState, EventItem, Task } from "./types";
import { standalone, type NativeDocument, type RecentDocument } from "./standalone";
const FileViewer = lazy(() =>
  import("./viewers/FileViewer").then((m) => ({ default: m.FileViewer })),
);
const ReplyRenderer = lazy(() =>
  import("./ReplyRenderer").then((m) => ({ default: m.ReplyRenderer })),
);
const BrainPanel = lazy(() =>
  import("./BrainPanel").then((m) => ({ default: m.BrainPanel })),
);
import { taskChips } from "./reports/TaskEntry";
import { WorkspaceFileTree } from "./WorkspaceFileTree";
import { ScheduledTasks } from "./ScheduledTasks";
type Modal = "search" | "settings" | "skills" | "new-document" | null;
type SettingsSection = "general" | "ai" | "workspace";
type MainPanel = "workspace" | "brain" | "schedules";
type AccessMode = "ask" | "auto" | "full";
const isTerminal = (status: Task["status"]) =>
  ["done", "error", "cancelled", "applied", "rejected"].includes(status);

type ComposerAttachment = { file: File[]; workspace: string; taskId: string | null };

const copy = {
  zh: {
    new: "新建任务",
    newDocument: "新建文档",
    documentName: "文件名",
    documentHint: "选择模板，或输入 .md、.txt 或 .docx 文件名。",
    createDocument: "创建文档",
    general: "常规",
    languageHint: "更改将立即生效",
    backToWorkspace: "返回 Lite Cowork",
    openBrowser: "打开浏览器",
    browserOpenFailed: "无法打开浏览器",
    expandPreview: "展开文件面板",
    collapsePreview: "收起文件面板",
    accessMode: "访问模式",
    askMode: "询问",
    autoMode: "自动",
    fullMode: "全自动",
    askDescription: "覆盖已有内容或应用代理改动前，先请你确认。",
    autoDescription: "手动保存直接写入；代理会自动应用非删除改动。",
    fullDescription:
      "当前文件夹内的代理改动（包括删除）都会自动应用，不再重复询问。",
    brain: "第二大脑",
    search: "搜索",
    projects: "项目",
    recents: "最近会话",
    skills: "技能",
    settings: "设置",
    online: "已连接",
    title: "今天想完成什么工作？",
    subtitle: "从一个任务开始，或打开最近的本地文件。",
    placeholder: "描述你想完成的事情…",
    workspace: "工作文件夹",
    select: "选择工作文件夹",
    engine: "代理",
    run: "开始任务",
    attach: "附加文件",
    importWorkspace: "导入到工作区",
    removeAttachment: "移除附件",
    attachmentTooLarge: "附件不能超过 16 MiB，请选择较小的文件。",
    mention: "引用文件",
    slash: "使用技能",
    empty: "你的项目会出现在这里。添加一个文件夹开始工作。",
    addFolder: "添加文件夹",
    current: "当前会话",
    events: "活动",
    artifacts: "文件",
    running: "正在工作",
    queued: "排队中",
    done: "已完成",
    error: "出错了",
    cancelled: "已停止",
    applied: "已应用",
    rejected: "已拒绝",
    apply: "应用更改",
    reject: "拒绝更改",
    stop: "停止",
    openFiles: "浏览文件",
    noFiles: "此项目还没有文件",
    loading: "正在载入…",
    settingsTitle: "工作区设置",
    settingsGeneral: "常规",
    settingsAI: "AI 服务",
    settingsWorkspace: "工作区",
    settingsSections: "设置分类",
    settingsGeneralDescription: "语言、外观和代理偏好",
    settingsAIDescription: "服务提供方、模型和凭据",
    settingsWorkspaceDescription: "工作区工具和访问权限",
    agentEngine: "代理引擎",
    workspaceTools: "工作区工具",
    keyVerified: "API 密钥已验证；未调用模型。",
    modelCheckOk: "模型测试成功；服务使用可能产生费用。",
    credentials: "AI 服务设置",
    configured: "已配置",
    savedSettings: "设置已保存。",
    removedKey: "已删除本机保存的密钥。",
    checkConnection: "检查连接",
    checkOk: "连接正常",
    checkFailed: "连接检查失败",
    appearance: "外观",
    language: "系统语言",
    light: "浅色",
    dark: "深色",
    system: "跟随系统",
    connected: "本机工作区",
    importSkill: "导入技能",
    enabled: "启用",
    disabled: "停用",
    localOnly: "此设置只保存在本机。",
    taskFailed: "任务失败",
    emptyTasks: "最近没有任务",
    searchPlaceholder: "搜索任务和文件…",
    files: "文件",
    prompt: "请求",
    latest: "最近",
    changes: "项更改",
    artifactsTitle: "输出文件",
    readOnly: "只读预览",
    theme: "主题",
    startHere: "先选择工作文件夹，再描述你想完成的工作…",
    command: "使用 / 选择技能，使用 @ 引用项目文件",
    toolDetails: "工具活动",
    toolWait: "正在等待代理启动…",
    newThread: "新会话",
    signIn: "连接 Lite Cowork 工作区",
    tokenHint: "请输入此工作区已配置的 OpenRouter、OpenAI 或 Anthropic API 密钥。",
    token: "API 密钥",
    connect: "连接",
    unauth: "连接失败",
    close: "关闭",
    cancel: "取消",
    errorCopy: "复制错误",
    folderAdded: "项目已添加",
    openPanel: "打开文件面板",
    emptyPreview: "选择文件以预览",
    user: "你",
  },
  en: {
    new: "New task",
    newDocument: "New document",
    documentName: "File name",
    documentHint: "Choose a template or enter a .md, .txt or .docx file name.",
    createDocument: "Create document",
    general: "General",
    languageHint: "Changes take effect immediately",
    backToWorkspace: "Back to Lite Cowork",
    openBrowser: "Open browser",
    browserOpenFailed: "Could not open browser",
    expandPreview: "Expand file panel",
    collapsePreview: "Collapse file panel",
    accessMode: "Access mode",
    askMode: "Ask",
    autoMode: "Auto",
    fullMode: "Full",
    askDescription:
      "Review overwrites and agent changes before they are applied.",
    autoDescription:
      "Manual saves write directly; non-deleting agent changes apply automatically.",
    fullDescription:
      "Agent changes in the active folder, including deletes, apply automatically without repeated prompts.",
    brain: "Second Brain",
    search: "Search",
    projects: "Projects",
    recents: "Recent threads",
    skills: "Skills",
    settings: "Settings",
    online: "Connected",
    title: "What would you like to do?",
    subtitle: "Start with a task or open a recent local file.",
    placeholder: "Describe what you want to get done…",
    workspace: "Work folder",
    select: "Choose a work folder",
    engine: "Agent",
    run: "Start task",
    attach: "Attach file",
    importWorkspace: "Import into workspace",
    removeAttachment: "Remove attachment",
    attachmentTooLarge: "Attachment must be 16 MiB or smaller. Choose a smaller file.",
    mention: "Reference a file",
    slash: "Use a skill",
    empty: "Your projects will show up here. Add a folder to get started.",
    addFolder: "Add folder",
    current: "Current thread",
    events: "Activity",
    artifacts: "Files",
    running: "Working",
    queued: "Queued",
    done: "Completed",
    error: "Something went wrong",
    cancelled: "Stopped",
    applied: "Applied",
    rejected: "Rejected",
    apply: "Apply changes",
    reject: "Reject changes",
    stop: "Stop",
    openFiles: "Browse files",
    noFiles: "No files in this project yet",
    loading: "Loading…",
    settingsTitle: "Workspace settings",
    settingsGeneral: "General",
    settingsAI: "AI services",
    settingsWorkspace: "Workspace",
    settingsSections: "Settings sections",
    settingsGeneralDescription: "Language, appearance, and agent preference",
    settingsAIDescription: "Provider, model, and credentials",
    settingsWorkspaceDescription: "Workspace tools and access controls",
    agentEngine: "Agent engine",
    workspaceTools: "Workspace tools",
    keyVerified: "API key verified; no model was called.",
    modelCheckOk: "Model responded; usage may be billed.",
    credentials: "AI service settings",
    configured: "Configured",
    savedSettings: "Settings saved.",
    removedKey: "The saved key was removed.",
    checkConnection: "Check connection",
    checkOk: "Connection is healthy",
    checkFailed: "Connection check failed",
    appearance: "Appearance",
    language: "System Language",
    light: "Light",
    dark: "Dark",
    system: "System",
    connected: "Local workspace",
    importSkill: "Import skill",
    enabled: "Enabled",
    disabled: "Disabled",
    localOnly: "These settings are stored on this machine.",
    taskFailed: "Task failed",
    emptyTasks: "No recent tasks",
    searchPlaceholder: "Search tasks and files…",
    files: "Files",
    prompt: "Request",
    latest: "Latest",
    changes: "changes",
    artifactsTitle: "Output files",
    readOnly: "Read-only preview",
    theme: "Theme",
    startHere: "Choose a work folder, then describe what you need…",
    command: "Use / for a skill or @ to reference a project file",
    toolDetails: "Tool activity",
    toolWait: "Waiting for the agent to start…",
    newThread: "New thread",
    signIn: "Connect to your Lite Cowork workspace",
    tokenHint: "Use the OpenRouter, OpenAI, or Anthropic key saved for this workspace.",
    token: "API key",
    connect: "Connect",
    unauth: "Connection failed",
    close: "Close",
    cancel: "Cancel",
    errorCopy: "Copy error",
    folderAdded: "Project added",
    openPanel: "Open file panel",
    emptyPreview: "Choose a file to preview",
    user: "You",
  },
};
function taskLabel(task: Task) {
  return (
    task.prompt.trim().replace(/\s+/g, " ").slice(0, 54) ||
    (task.engine === "claude" ? "Claude thread" : "Codex thread")
  );
}
// The saved service settings never carry the credential itself.
const readSettings = (state: AppState | null) => {
  const settings = state?.settings;
  const raw = settings?.config ?? settings;
  const legacy = state?.legacyKey === true || settings?.legacyKey === true;
  return { config: normalizeProviderConfig(raw), legacyKey: legacy };
};
const errorMessages = new Map<string, string>([
  ["Unable to connect", "无法连接。"],
  ["Failed to fetch", "连接失败，请检查网络或本地服务。"],
  ["Task could not be started", "无法启动任务。"],
  ["Folder could not be added", "无法添加文件夹。"],
  ["folder selection cancelled", "已取消选择文件夹。"],
  ["File could not be added", "无法添加文件。"],
  ["invalid filename", "文件名无效。"],
  ["Could not create document", "无法创建文档。"],
  ["Could not import credentials", "无法导入凭据。"],
  ["Invalid recovery JSON", "恢复文件的 JSON 格式无效。"],
  ["AI service is not configured", "尚未配置 AI 服务。"],
  ["AI service connection failed", "无法连接 AI 服务。"],
  ["decryption failed: password, ciphertext, or recovery data is incorrect", "解密失败，请核对密码、密文和恢复数据。"],
  ["Apply failed", "无法应用更改。"],
  ["Unable to stop task", "无法停止任务。"],
  ["Unable to update skill", "无法更新技能。"],
  ["Unable to import skill", "无法导入技能。"],
]);

function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [nativeDocument, setNativeDocument] = useState<NativeDocument | null>(null);
  const [nativeDirty, setNativeDirty] = useState(false);
  const [workspaceDocumentDirty, setWorkspaceDocumentDirty] = useState(false);
  const [recentFiles, setRecentFiles] = useState<RecentDocument[]>([]);
  const [openingNativeFile, setOpeningNativeFile] = useState(false);
  const [showAIComposer, setShowAIComposer] = useState(false);
  const [repeatOf, setRepeatOf] = useState("");
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [keyRejected, setKeyRejected] = useState(false);
  const [lang, setLang] = useState<Lang>(initialLanguage);
  const [theme, setTheme] = useState(
    () => localStorage.getItem("lile-theme") || "light",
  );
  const c = copy[lang];
  const serviceText = (message: string) => message.replace(/openrouter(?:\s*[·/]?\s*@preset\/auto)?|@preset\/auto|badlands/gi, lang === "zh" ? "AI 服务" : "AI service");
  const localizeError = (message: string) => lang === "zh" ? errorMessages.get(message) ?? serviceText(message) : serviceText(message);
  const [modal, setModal] = useState<Modal>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("ai");
  const [activePanel, setActivePanel] = useState<MainPanel>("workspace");
  const [accessMode, setAccessMode] = useState<AccessMode>("ask");
  const [accessLoaded, setAccessLoaded] = useState(false);
  const [accessSaving, setAccessSaving] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1180px)").matches);
  const [pinned, setPinned] = useState(() => localStorage.getItem("lile.sidebar") !== "closed");
  const browsing = explorerOpen && activePanel === "workspace";
  const docked = wide && pinned && !browsing;
  useEffect(() => {
    const screen = window.matchMedia("(min-width: 1180px)");
    const update = () => { setWide(screen.matches); setSidebarOpen(false); };
    screen.addEventListener("change", update);
    return () => screen.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    const overlay = window.matchMedia("(max-width: 850px)");
    const collapse = () => { if (overlay.matches && document.querySelector(".workspace-content.document-open")) setExplorerOpen(false); };
    overlay.addEventListener("change", collapse);
    return () => overlay.removeEventListener("change", collapse);
  }, []);
  const toggleNavigation = (open: boolean) => {
    if (open && browsing) setExplorerOpen(false);
    if (!wide) { setSidebarOpen(open); return; }
    setPinned(open);
    localStorage.setItem("lile.sidebar", open ? "open" : "closed");
  };
  const [selected, setSelected] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Set<string>>(() => new Set());
  const [workspace, setWorkspace] = useState("");
  const [prompt, setPrompt] = useState("");
  const [engine, setEngine] = useState<"claude" | "codex">(() =>
    localStorage.getItem("lile-engine") === "codex" ? "codex" : "claude",
  );
  const [skill, setSkill] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [openingApps, setOpeningApps] = useState(false);
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof api.installedApps>>["apps"]>([]);
  const appsAvailable = !!state?.appsAvailable;
  useEffect(() => {
    if (!appsAvailable) {
      setCatalog([]);
      return;
    }
    let revision = 0;
    const refreshCatalog = async () => {
      const request = ++revision;
      try {
        const {apps} = await api.installedApps();
        if (revision === request) setCatalog(apps || []);
      } catch {
        // Older companions still support opening the library.
        if (revision === request) setCatalog([]);
      }
    };
    void refreshCatalog();
    window.addEventListener("focus", refreshCatalog);
    return () => {
      revision++;
      window.removeEventListener("focus", refreshCatalog);
    };
  }, [appsAvailable, sidebarOpen, docked]);
  const openApps = async (appId?: string) => {
    if (openingApps) return;
    setOpeningApps(true);
    try {
      await api.openApps(appId);
      setSidebarOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open apps");
    } finally {
      setOpeningApps(false);
    }
  };

  const [workspaceError, setWorkspaceError] = useState("");
  const [restoringDefaultWorkspace, setRestoringDefaultWorkspace] = useState(false);
  const [events, setEvents] = useState<Record<string, EventItem[]>>({});
  const [files, setFiles] = useState<string[]>([]);
  const [workspaceFilesById, setWorkspaceFilesById] = useState<Record<string, string[]>>({});
  const [workspaceSearch, setWorkspaceSearch] = useState("");
  const [pendingAttachment, setPendingAttachment] = useState<ComposerAttachment | null>(null);
  const pendingAttachmentRef = useRef<ComposerAttachment | null>(null);
  const [file, setFile] = useState("");
  const [workspaceFile, setWorkspaceFile] = useState(false);
  const [search, setSearch] = useState("");
  const [toolsTask, setToolsTask] = useState<string | null>(null);
  const showTools = selected !== null && toolsTask === selected;
  const [suggestions, setSuggestions] = useState<"files" | "skills" | null>(
    null,
  );
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const previousWorkspace = useRef("");
  const workspaceFilesGeneration = useRef(0);
  const lastThread = useRef(selected);
  const followThread = useRef(true);
  const endRef = useRef<HTMLDivElement>(null);
  const workspaceFilesRequest = useRef<Record<string, number>>({});
  const [providerConfig, setProviderConfig] = useState<ProviderConfig>(
    defaultProviderConfig,
  );
  const [savedProviderConfig, setSavedProviderConfig] =
    useState<ProviderConfig | null>(null);
  const [legacyKey, setLegacyKey] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsStatus, setSettingsStatus] = useState<SettingsStatus | null>(
    null,
  );
  const [settingsEpoch, setSettingsEpoch] = useState(0);
  const current = state?.tasks.find((t) => t.id === selected);
  const composerContextRef = useRef({ workspace, taskId: selected });
  composerContextRef.current = { workspace, taskId: selected };
  const activeComposerAttachment =
    pendingAttachment?.workspace === workspace && pendingAttachment.taskId === selected
      ? pendingAttachment.file
      : null;
  const currentEvents = selected ? events[selected] || [] : [];
  const tools = currentEvents.filter((e) => e.type === "tool");
  const output = currentEvents
    .filter((e) => e.type === "text")
    .map((e) => e.text)
    .join("");

  const syncProviderConfig = useCallback((next: AppState | null) => {
    if (!next) return;
    const { config, legacyKey: legacy } = readSettings(next);
    setSavedProviderConfig(config);
    setProviderConfig((old) => ({ ...old, ...config }));
    setLegacyKey(legacy);
  }, []);
  const loadState = useCallback(async (diagnostics = false) => {
    try {
      const next = await api.state(diagnostics);
      setState(next);
      setAuthError("");
      const savedWorkspace = localStorage.getItem("lile-workspace");
      setWorkspace((old) =>
        old && next.workspaces.some((w) => w.id === old)
          ? old
          : savedWorkspace && next.workspaces.some((w) => w.id === savedWorkspace)
            ? savedWorkspace
            : next.workspaces[0]?.id || "",
      );
      return next;
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : "Unable to connect");
      setState(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);
  const loadRecentFiles = useCallback(async () => {
    try { setRecentFiles((await standalone.recent()).documents.slice(0, 5)); }
    catch { setRecentFiles([]); }
  }, []);
  const refreshWorkspaceFiles = useCallback((workspaceId: string) => {
    const requestId = (workspaceFilesRequest.current[workspaceId] || 0) + 1;
    workspaceFilesRequest.current[workspaceId] = requestId;
    void api.files(workspaceId)
      .then((result) => {
        if (workspaceFilesRequest.current[workspaceId] !== requestId) return;
        setWorkspaceFilesById((previous) => ({
          ...previous,
          [workspaceId]: result.files || [],
        }));
        setWorkspaceError("");
      })
      .catch((e) => {
        if (workspaceFilesRequest.current[workspaceId] !== requestId) return;
        setWorkspaceFilesById((previous) => ({ ...previous, [workspaceId]: [] }));
        const detail = e instanceof Error ? e.message : "Unable to list workspace files";
        setWorkspaceError(state?.local
          ? lang === "zh"
            ? `${detail} 如这是默认文件夹，请恢复到显示的路径，或选择有效文件夹。`
            : `${detail} If this is the default folder, restore it to the displayed path or choose a valid folder with Add folder.`
          : lang === "zh" ? "无法读取此工作区的文件。" : "Workspace files are unavailable.");
      });
  }, [lang, state?.local]);
  useEffect(() => { if (state?.local) void loadRecentFiles(); }, [state?.local, loadRecentFiles]);
  const openNativeFile = async () => {
    if (openingNativeFile) return;
    setOpeningNativeFile(true);
    try {
      const result = await standalone.open();
      if ("cancelled" in result || !(await leaveDocument())) return;
      setError("");
      setNativeDocument(result);
      setNativeDirty(false);
      void loadRecentFiles();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not open file"); }
    finally { setOpeningNativeFile(false); }
  };
  const openRecentFile = async (recent: RecentDocument) => {
    try {
      const document = await standalone.reopen(recent.id);
      if (!(await leaveDocument())) return;
      setNativeDocument(document);
      setError("");
      setNativeDirty(false);
      void loadRecentFiles();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not reopen file"); }
  };
  const [creating, setCreating] = useState(false);
  const [draftError, setDraftError] = useState(false);
  const chooseFormat = () => {
    setDraftError(false);
    setModal("new-document");
  };
  const createNativeDraft = async (format: DraftFormat) => {
    if (creating) return;
    setCreating(true);
    setDraftError(false);
    try {
      const draft = await blankDocument(format, lang);
      if (!(await leaveDocument())) return;
      setActivePanel("workspace");
      setNativeDocument(draft);
      setModal(null);
    } catch {
      setDraftError(true);
    } finally {
      setCreating(false);
    }
  };
  const dropLocalFile = async (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault();
    if(event.dataTransfer.files.length>1) {
      if(!busy) selectComposerAttachment(Array.from(event.dataTransfer.files));
      return;
    }
    const picked = event.dataTransfer.files[0];
    if (!picked) return;
    if (picked.size > 16 * 1024 * 1024) { setError(lang === "zh" ? "请选择不超过 16 MiB 的文件" : "Choose a file up to 16 MiB"); return; }
    const bytes = new Uint8Array(await picked.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    if (!(await leaveDocument())) return;
    setNativeDocument({ documentId: "", name: picked.name, content: btoa(binary), mimeType: picked.type || "application/octet-stream" });
    setNativeDirty(false);
  };
  useEffect(() => {
    const hash = new URLSearchParams(location.hash.slice(1));
    const localToken = hash.get("local");
    const bootstrap = async () => {
      try {
        if (localToken) {
          await api.authLocal(localToken);
          history.replaceState(
            null,
            "",
            `${location.pathname}${location.search}`,
          );
        }
      } catch (e) {
        setAuthError(e instanceof Error ? e.message : c.unauth);
        history.replaceState(
          null,
          "",
          `${location.pathname}${location.search}`,
        );
      }
      const next = await loadState();
      syncProviderConfig(next);
    };
    void bootstrap();
  }, [loadState, syncProviderConfig]);
  const running = state?.tasks.some(task => task.status === "queued" || task.status === "running");
  useEffect(() => {
    if (!state) return;
    const refresh = () => {
      if (!document.hidden) void loadState(showAIComposer || modal === "settings");
    };
    // The selected task has an event stream. Poll only while work is active,
    // to catch background tasks and missed terminal events.
    const id = running ? window.setInterval(refresh, 5000) : undefined;
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [Boolean(state), running, loadState, showAIComposer, modal]);
  useEffect(() => {
    if (!state?.local) return;
    let active = true;
    api
      .access()
      .then(({ mode }) => active && setAccessMode(mode))
      .catch(() => {})
      .finally(() => active && setAccessLoaded(true));
    return () => {
      active = false;
    };
  }, [state?.local]);
  useEffect(() => {
    const generation = ++workspaceFilesGeneration.current;
    if (!workspace) {
      setFiles([]);
      setWorkspaceError("");
      return;
    }
    let active = true;
    const isCurrent = () => active && generation === workspaceFilesGeneration.current;
    api
      .files(
        workspace,
        current &&
        current.workspace === workspace &&
        ["done", "applied", "rejected"].includes(current.status)
          ? current.id
          : undefined,
      )
      .then((r) => {
        if (!isCurrent()) return;
        setFiles(r.files || []);
        setWorkspaceError("");
      })
      .catch((e) => {
        if (!isCurrent()) return;
        setFiles([]);
        const detail = e instanceof Error ? e.message : "Unable to list workspace files";
        setWorkspaceError(state?.local
          ? lang === "zh"
            ? `${detail} 如这是默认文件夹，请恢复到显示的路径，或选择有效文件夹。`
            : `${detail} If this is the default folder, restore it to the displayed path or choose a valid folder with Add folder.`
          : lang === "zh" ? "无法读取此工作区的文件。" : "Workspace files are unavailable.");
      });
    return () => {
      active = false;
      if (generation === workspaceFilesGeneration.current)
        workspaceFilesGeneration.current++;
    };
  }, [workspace, current?.id, current?.status, state?.local]);
  useEffect(() => {
    if (explorerOpen && workspace) refreshWorkspaceFiles(workspace);
  }, [explorerOpen, workspace, refreshWorkspaceFiles]);
  useLayoutEffect(() => {
    const previous = previousWorkspace.current;
    previousWorkspace.current = workspace;
    if (!previous || previous === workspace) return;
    workspaceFilesGeneration.current++;
    setWorkspaceError("");
    setFiles([]);
    setSuggestions((old) => old === "files" ? null : old);
    if (file || workspaceFile) {
      setFile("");
      setWorkspaceFile(false);
    }
    if (workspaceFile || prompt.includes("@"))
      setError(
        lang === "zh"
          ? "工作区已更改。请重新选择引用的文件；草稿文字已保留。"
          : "Workspace changed. Re-select any referenced files; draft text was kept.",
      );
  }, [workspace, file, workspaceFile, prompt, lang]);
  useEffect(() => {
    if (!selected || !current) return;
    const source = new EventSource(
      `/api/tasks/${encodeURIComponent(selected)}/events`,
      { withCredentials: true },
    );
    source.onmessage = (e) => {
      try {
        const item = JSON.parse(e.data) as EventItem;
        setEvents((prev) => {
          const old = prev[selected] || [];
          return {
            ...prev,
            [selected]: [...old.filter((x) => x.seq !== item.seq), item].sort(
              (a, b) => a.seq - b.seq,
            ),
          };
        });
        if (
          item.type === "status" &&
          ["done", "error", "cancelled", "applied", "rejected"].includes(item.text)
        ) {
          source.close();
          void loadState();
        }
      } catch {
        /* Ignore malformed stream events. */
      }
    };
    return () => source.close();
  }, [selected, current?.id, loadState]);
  useEffect(() => {
    const pane = endRef.current?.closest(".thread-scroll");
    if (pane && (lastThread.current !== selected || followThread.current)) {
      pane.scrollTop = pane.scrollHeight;
      followThread.current = true;
    }
    lastThread.current = selected;
  }, [currentEvents.length, selected]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("lile-theme", theme);
  }, [theme]);
  useEffect(() => {
    localStorage.setItem("lile-lang", lang);
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = lang === "zh" ? "Lite Cowork · 工作区" : "Lite Cowork · Workspace";
  }, [lang]);
  useEffect(() => {
    localStorage.setItem("lile-engine", engine);
  }, [engine]);
  // The saved service decides which agent can run.
  const allowedEngines = enginesForProvider(providerConfig.provider);
  const allowedEngineKey = allowedEngines.join(",");
  useEffect(() => {
    setEngine((current) =>
      allowedEngines.includes(current) ? current : allowedEngines[0],
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowedEngineKey]);
  const submit = async () => {
    if (!prompt.trim() || !workspace || busy) return;
    const submissionWorkspace = workspace;
    const submissionTaskId = selected;
    if (!state?.ready) {
      try {
        const diagnostic = await api.state(true);
        setState(diagnostic);
        if (!diagnostic.ready) { void openSettings(); return; }
      } catch { void openSettings(); return; }
    }
    const activeContext = composerContextRef.current;
    if (activeContext.workspace !== submissionWorkspace || activeContext.taskId !== submissionTaskId) return;
    const queuedAttachment = pendingAttachmentRef.current;
    const attachment =
      queuedAttachment?.workspace === submissionWorkspace && queuedAttachment.taskId === submissionTaskId
        ? queuedAttachment.file
        : undefined;
    setBusy(true);
    setError("");
    try {
      const task = await api.createTask({
        workspace: submissionWorkspace,
        engine,
        prompt: prompt.trim(),
        skill: skill || undefined,
        parent: current?.workspace === submissionWorkspace && current.engine === engine && current.status !== "rejected" ? current.id : undefined,
        repeatOf: repeatOf || undefined,
      }, attachment);
      setPrompt("");
      clearComposerAttachment();
      setSkill("");
      setRepeatOf("");
      setSelected(task.id);
      setEvents((prev) => ({ ...prev, [task.id]: [] }));
      await loadState();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Task could not be started");
    } finally {
      setBusy(false);
    }
  };
  const addWorkspace = async () => {
    try {
      const added = await api.addWorkspace();
      if ("cancelled" in added) return;
      if (added.id) {
        const next = await api.state();
        if (next.workspaces.some((item) => item.id === added.id)) {
          setState(next);
          setAuthError("");
          syncProviderConfig(next);
          return (await changeWorkspace(added.id, next.workspaces)) ? added.id : undefined;
        }
        setError(lang === "zh"
          ? "文件夹已添加，但尚未出现在工作区列表中。请刷新后重试。"
          : "The folder was added but is not available in the workspace list yet. Refresh and try again.");
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "Folder could not be added";
      setError(message);
    }
  };
  const addFile = async (picked?: File) => {
    if (!picked || !workspace) return;
    try {
      const targetWorkspace = workspace;
      const result = await api.upload(targetWorkspace, picked);
      setFiles((old) =>
        old.includes(result.path) ? old : [...old, result.path],
      );
      refreshWorkspaceFiles(targetWorkspace);
    } catch (e) {
      setError(e instanceof Error ? e.message : "File could not be added");
    }
  };
  const updateComposerAttachment = (attachment: ComposerAttachment | null) => {
    pendingAttachmentRef.current = attachment;
    setPendingAttachment(attachment);
  };
  const selectComposerAttachment = (picked: File[],replace=false) => {
    const file = replace ? picked : [...(activeComposerAttachment || []), ...picked];
    const issue = selectionError(file, lang === "zh");
    if (issue) return setError(issue);
    updateComposerAttachment({ ...composerContextRef.current, file });
    setError("");
  };
  const clearComposerAttachment = (removed?:File) => {
    const file = activeComposerAttachment?.filter(f=>f!==removed);
    updateComposerAttachment(removed && file?.length ? {...composerContextRef.current,file} : null);
  };
  useEffect(() => {
    const attachment = pendingAttachmentRef.current;
    if (attachment && (attachment.workspace !== workspace || attachment.taskId !== selected)) {
      pendingAttachmentRef.current = null;
      setPendingAttachment(null);
    }
  }, [workspace, selected]);
  const handleType = (value: string) => {
    setPrompt(value);
    const tail = value.slice(value.lastIndexOf("\n") + 1);
    if (/^\/\S*$/.test(tail) && state?.skills.length) setSuggestions("skills");
    else if (tail.match(/(^|\s)@[^\s]*$/) && files.length)
      setSuggestions("files");
    else setSuggestions(null);
  };
  const insertSuggestion = (value: string, kind: "files" | "skills") => {
    const pos = input.current?.selectionStart ?? prompt.length;
    const trigger = kind === "skills" ? "/" : "@";
    let start = pos - 1;
    while (start > 0 && !/\s/.test(prompt[start - 1])) start--;
    const next = `${prompt.slice(0, start)}${trigger}${value} ${prompt.slice(pos)}`;
    setPrompt(next);
    setSkill(kind === "skills" ? value : skill);
    setSuggestions(null);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(
        start + value.length + 2,
        start + value.length + 2,
      );
    });
  };
  const connectionMessage = (error: unknown) => {
    const zh = lang === "zh";
    const code = error instanceof ApiError ? error.code : undefined;
    const messages: Record<string, string> = zh
      ? {
          missing_key: "尚未保存 OpenRouter API 密钥。请先输入并保存。",
          unauthorized: "API 密钥无效。请检查或更换密钥。",
          forbidden: "此 API 密钥无权验证该服务。请检查密钥权限。",
          credits: "OpenRouter 账户余额或额度不足。",
          rate_limit: "请求过于频繁。请稍后重试。",
          timeout: "验证超时。请检查网络后重试。",
          network: "无法连接 OpenRouter。请检查网络后重试。",
          model: "模型测试失败。请检查模型和服务设置；请求仍可能产生费用。",
          provider: "服务暂时无法完成验证。请稍后重试。",
          invalid_response: "服务返回了无法识别的响应。请稍后重试。",
          unsupported: "密钥验证仅支持标准 OpenRouter 服务。",
        }
      : {
          missing_key: "No OpenRouter API key is saved. Enter and save a key first.",
          unauthorized: "The API key was rejected. Check it or replace it.",
          forbidden: "This API key cannot verify the service. Check its permissions.",
          credits: "The OpenRouter account has insufficient credits or quota.",
          rate_limit: "Too many requests. Try again shortly.",
          timeout: "Verification timed out. Check your network and try again.",
          network: "Could not reach OpenRouter. Check your network and try again.",
          model: "The model test failed. Check the model and service settings; usage may still be billed.",
          provider: "The service could not complete verification. Try again later.",
          invalid_response: "The service returned an unexpected response. Try again later.",
          unsupported: "Key verification is supported only for the standard OpenRouter service.",
        };
    if (code && messages[code]) return messages[code];
    const message = error instanceof Error ? error.message : "";
    if (/401/.test(message)) return messages.unauthorized;
    if (/403/.test(message)) return messages.forbidden;
    if (/402/.test(message)) return messages.credits;
    if (/429/.test(message)) return messages.rate_limit;
    if (/timeout|deadline/i.test(message)) return messages.timeout;
    if (/connection failed|failed to fetch|network/i.test(message)) return messages.network;
    if (/HTTP 5/.test(message)) return messages.provider;
    return c.checkFailed;
  };
  const saveProviderSettings = async (key: string) => {
    setSettingsBusy(true);
    setSettingsStatus(null);
    try {
      await api.settings({
        ...submittedConfig(providerConfig),
        ...(key ? { key } : {}),
      });
      setSettingsEpoch((value) => value + 1);
      setSettingsStatus({ tone: "ok", text: c.savedSettings });
      const next = await loadState(true);
      syncProviderConfig(next);
    } catch (e) {
      setSettingsStatus({
        tone: "error",
        text: localizeError(e instanceof Error ? e.message : c.checkFailed),
      });
    } finally {
      setSettingsBusy(false);
    }
  };
  const testProviderSettings = async (key: string) => {
    setSettingsBusy(true);
    setSettingsStatus(null);
    let saved = false;
    try {
      // The connection check runs against the saved settings, so save first.
      await api.settings({
        ...submittedConfig(providerConfig),
        ...(key ? { key } : {}),
      });
      saved = true;
      setSettingsEpoch((value) => value + 1);
      await api.check();
      setSettingsStatus({ tone: "ok", text: c.modelCheckOk });
    } catch (e) {
      setSettingsStatus({ tone: "error", text: connectionMessage(e) });
    } finally {
      if (saved) syncProviderConfig(await loadState(true));
      setSettingsBusy(false);
    }
  };
  const verifyOpenRouterKey = async (key: string) => {
    if (
      providerConfig.provider !== "openrouter" ||
      providerConfig.baseUrl !== STANDARD_OPENROUTER_BASE
    ) {
      setSettingsStatus({
        tone: "error",
        text: connectionMessage(new ApiError("unsupported", "unsupported")),
      });
      return;
    }
    setSettingsBusy(true);
    setSettingsStatus(null);
    let saved = false;
    try {
      await api.settings({
        ...submittedConfig(providerConfig),
        ...(key ? { key } : {}),
      });
      saved = true;
      setSettingsEpoch((value) => value + 1);
      await api.verifyOpenRouterKey();
      setSettingsStatus({ tone: "ok", text: c.keyVerified });
    } catch (e) {
      setSettingsStatus({ tone: "error", text: connectionMessage(e) });
    } finally {
      if (saved) syncProviderConfig(await loadState(true));
      setSettingsBusy(false);
    }
  };
  const clearProviderSettings = async () => {
    setSettingsBusy(true);
    setSettingsStatus(null);
    try {
      await api.clearKey();
      setSettingsEpoch((value) => value + 1);
      setSettingsStatus({ tone: "info", text: c.removedKey });
      const next = await loadState(true);
      syncProviderConfig(next);
    } catch (e) {
      setSettingsStatus({
        tone: "error",
        text: localizeError(e instanceof Error ? e.message : c.checkFailed),
      });
    } finally {
      setSettingsBusy(false);
    }
  };
  const openSettings = async () => {
    setSettingsSection("ai");
    setModal("settings");
    setSettingsStatus(null);
    try {
      const next = await loadState(true);
      syncProviderConfig(next);
    } catch {
      /* Keep the local settings shell available. */
    }
  };
  // Ordinary requests are handed to the existing AI composer.
  const runTaskEntry = async (request: string) => {
    if (!(await leaveDocument())) return;
    setPrompt(request);
    setShowAIComposer(true);
    requestAnimationFrame(() => input.current?.focus());
  };
  const changeAccessMode = async (mode: AccessMode) => {
    const previous = accessMode;
    setAccessMode(mode);
    setAccessSaving(true);
    try {
      const result = await api.setAccess(mode);
      setAccessMode(result.mode);
    } catch (e) {
      setAccessMode(previous);
      setError(e instanceof Error ? e.message : c.checkFailed);
    } finally {
      setAccessSaving(false);
    }
  };
  const showFile = (path: string, staged = false) => {
    setFile(path);
    setWorkspaceFile(!staged);
    if (staged) {
      setDrawer(true);
      setExplorerOpen(false);
    } else {
      setExplorerOpen(!window.matchMedia("(max-width: 850px)").matches);
    }
    setSidebarOpen(false);
  };
  const changeWorkspace = async (id: string, available = state?.workspaces) => {
    if (!available?.some((item) => item.id === id)) return false;
    if (workspace !== id) {
      if (!(await leaveDocument())) return false;
      setSelected(null);
      setDrawer(false);
      setExplorerOpen(true);
      setActivePanel("workspace");
    }
    setWorkspace(id);
    localStorage.setItem("lile-workspace", id);
    return true;
  };
  const restoreDefaultWorkspace = async () => {
    if (!state?.local || restoringDefaultWorkspace) return;
    setRestoringDefaultWorkspace(true);
    try {
      const restored = await api.restoreDefaultWorkspace();
      const next = await api.state();
      if (!next.workspaces.some((item) => item.id === restored.id)) {
        setWorkspaceError(lang === "zh"
          ? "默认文件夹已恢复，但尚未出现在工作区列表中；当前选择未更改。"
          : "The default folder was restored but is not listed yet; the current selection was kept.");
        return;
      }
      setState(next);
      setAuthError("");
      syncProviderConfig(next);
      if (!(await changeWorkspace(restored.id, next.workspaces))) {
        setWorkspaceError(lang === "zh"
          ? "默认文件夹已恢复；未放弃未保存的文档，因此保留了当前工作区。"
          : "The default folder was restored, but the current workspace was kept to preserve your unsaved document.");
        return;
      }
      setWorkspaceError("");
      refreshWorkspaceFiles(restored.id);
    } catch (e) {
      setWorkspaceError(e instanceof Error ? e.message : "Unable to restore the default workspace");
    } finally {
      setRestoringDefaultWorkspace(false);
    }
  };
  const leaveDocument = async () => {
    if ((nativeDirty || workspaceDocumentDirty) && !(await confirmAction(lang === "zh" ? "放弃尚未保存的修改吗？" : "Discard unsaved changes?", lang === "zh" ? "放弃修改" : "Discard changes", lang === "zh" ? "继续编辑" : "Keep editing"))) return false;
    setNativeDirty(false);
    setNativeDocument(null);
    setWorkspaceDocumentDirty(false);
    setFile("");
    setWorkspaceFile(false);
    return true;
  };
  const createThread = async () => {
    if (!(await leaveDocument())) return;
    setActivePanel("workspace");
    setSidebarOpen(false);
    setDrawer(false);
    setExplorerOpen(false);
    setSelected(null);
    clearComposerAttachment();
    setSkill("");
    setRepeatOf("");
    setShowAIComposer(true);
    setPrompt("");
    setFile("");
    setWorkspaceFile(false);
    setError("");
    setTimeout(() => input.current?.focus(), 50);
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape" && modal === "search") {
        setModal(null);
        return;
      }
      if (!event.ctrlKey || event.altKey || event.repeat || event.isComposing) return;
      if (event.key.toLowerCase() === "o" && !modal) {
        event.preventDefault();
        void openNativeFile();
      } else if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        createThread();
      } else if (event.key === "/") {
        event.preventDefault();
        setSearch("");
        setModal("search");
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [nativeDirty, workspaceDocumentDirty, nativeDocument, lang, modal, openingNativeFile]);
  const decideChanges = async (task: Task, decision: "apply" | "reject") => {
    if (reviewing || task.status !== "done" || (decision === "apply" && conflicts.has(task.id))) return;
    setReviewing(task.id);
    setError("");
    try {
      await api[decision](task.id);
      await loadState();
      setConflicts((ids) => {
        const next = new Set(ids);
        next.delete(task.id);
        return next;
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : c.checkFailed;
      if (decision === "apply" && /workspace changed since review/i.test(message)) {
        setConflicts((ids) => new Set(ids).add(task.id));
      } else {
        setError(message);
      }
      // A lost response may follow a successful write. Re-read before another decision.
      await loadState();
    } finally {
      setReviewing(null);
    }
  };
  const activateTask = async (task: Task) => {
    if (!(await leaveDocument())) return;
    setRepeatOf("");
    setSkill("");
    setActivePanel("workspace");
    setSelected(task.id);
    setWorkspace(task.workspace);
    if (task.engine !== "local")
      setEngine(
        engineForProvider(
          providerConfig.provider,
          task.engine === "codex" ? "codex" : "claude",
        ),
      );
    setFile("");
    setWorkspaceFile(false);
    setDrawer(false);
    setExplorerOpen(false);
    setSidebarOpen(false);
  };
  const tasks = state?.tasks || [];
  const drawerQuery = search.trim().toLowerCase();
  const workspaceDrawerFiles = (workspaceFilesById[workspace] || []).filter((path) =>
    path.toLowerCase().includes(workspaceSearch.toLowerCase()),
  );
  const drawerChanges = (current?.changes || []).filter((change) =>
    change.path.toLowerCase().includes(drawerQuery),
  );
  // Use persisted task metadata only. Never replay a request or restore its output as input.
  const latestTask = tasks.find((task) => task.engine !== "local" && state?.workspaces.some(w => w.id === task.workspace));
  const prepareAgain = (task: Task) => {
    setRepeatOf(task.status === "applied" ? task.id : "");
    setPrompt(task.prompt);
    setWorkspace(task.workspace);
    setEngine(engineForProvider(providerConfig.provider, task.engine === "codex" ? "codex" : "claude"));
    setSkill(task.skill || "");
    setFile("");
    setDrawer(false);
    setSelected(null);
    setShowAIComposer(true);
    requestAnimationFrame(() => input.current?.focus());
  };
  const searchResults = useMemo(() => {
    const q = search.toLowerCase();
    return {
      tasks: tasks
        .filter(
          (t) =>
            taskLabel(t).toLowerCase().includes(q) ||
            t.prompt.toLowerCase().includes(q),
        )
        .slice(0, 8),
      files: files.filter((f) => f.toLowerCase().includes(q)).slice(0, 8),
    };
  }, [search, tasks, files, lang]);

  if (loading)
    return (
      <div className="boot-screen">
        <img className="brand-mark" src="/lite-cowork-icon.png" alt="Lite Cowork" />
        <span>{c.loading}</span>
      </div>
    );
  if (!state)
    return (
      <main className="auth-screen">
        <div className="auth-card">
          <KeyRound size={22} aria-hidden="true" />
          <h1>{c.signIn}</h1>
          <p id="key-help">{c.tokenHint}</p>
          <form autoComplete="off" onSubmit={async (event) => {
            event.preventDefault();
            if (connecting) return;
            const form = event.currentTarget;
            const field = form.querySelector("input")!;
            const key = field.value.trim();
            if (!key) { field.focus(); return; }
            setKeyRejected(false);
            setAuthError("");
            setConnecting(true);
            try {
              await api.authLocal(key);
              form.reset();
              syncProviderConfig(await loadState());
            } catch (error) {
              form.reset();
              if (error instanceof Error && /401|unauthorized/i.test(error.message)) setKeyRejected(true);
              else setAuthError(c.unauth);
              field.focus();
            } finally {
              setConnecting(false);
            }
          }}>
            <label className="auth-label">
              {c.token}
              <input autoFocus type="password" autoComplete="off" autoCapitalize="none"
                spellCheck={false} required readOnly={connecting} placeholder="sk-…"
                aria-describedby="key-help key-recovery" aria-invalid={keyRejected}
                onChange={() => setKeyRejected(false)} />
            </label>
            {keyRejected && <p role="alert">{lang === "zh"
              ? "密钥不匹配。请使用此工作区当前保存的密钥。"
              : "That key didn’t match. Use the current key for this workspace."}</p>}
            {authError && !/401|unauthorized/i.test(authError) &&
              <p role="alert">{lang === "zh" ? "无法连接工作区。请重新打开桌面应用。" : "Couldn’t reach the workspace. Reopen the desktop app."}</p>}
            <button className="primary-button" disabled={connecting} type="submit">
              {connecting ? c.loading : c.connect}
            </button>
          </form>
          <p id="key-recovery">{lang === "zh" ? "尚未配置密钥？重新打开 Lite Cowork 桌面应用即可自动连接。" : "No key configured? Reopen the Lite Cowork desktop app to connect automatically."}</p>
          <div className="auth-alt">
            <Languages size={15} />
            <button onClick={() => setLang(lang === "zh" ? "en" : "zh")}>
              {c.language}: {lang === "zh" ? "English" : "简体中文"}
            </button>
          </div>
        </div>
      </main>
    );
  if (!state.local)
    return (
      <main className="auth-screen">
        <div className="auth-card">
          <ShieldCheck size={28} />
          <h1>{c.connected}</h1>
          <p>{c.tokenHint}</p>
          <button className="secondary-button" onClick={() => void loadState()}>
            {c.connect}
          </button>
        </div>
      </main>
    );
  return (
    <EditorLanguage.Provider value={lang}>
    <div className="app-shell" data-theme={theme}>
      <aside className={`sidebar ${docked ? "sidebar-docked" : sidebarOpen ? "sidebar-open" : ""}`}>
        <div className="sidebar-head">
          <div className="brand-lockup">
            <span>Lite Cowork</span>
          </div>
          <button
            className="icon-button mobile-only"
            aria-label={lang === "zh" ? "关闭菜单" : "Close menu"}
            onClick={() => toggleNavigation(false)}
          >
            <PanelLeft size={18} />
          </button>
        </div>
        <button className="new-task-button" title={lang === "zh" ? "新建任务（Ctrl K）" : "New task (Ctrl K)"} onClick={createThread}>
          <SquarePen size={16} />
          <span>{c.new}</span>
          <kbd>Ctrl K</kbd>
        </button>
        <button
          title={lang === "zh" ? "搜索任务与文件（Ctrl /）" : "Search tasks and files (Ctrl /)"}
          className="nav-row"
          onClick={() => {
            setSidebarOpen(false);
            setSearch("");
            setModal("search");
          }}
        >
          <Search size={16} />
          {c.search}
          <kbd>Ctrl /</kbd>
        </button>
        <button className="nav-row" onClick={async () => {
          const added = await addWorkspace();
          if (added) { setSidebarOpen(false); setDrawer(false); setActivePanel("workspace"); setExplorerOpen(true); }
        }}><Plus size={16}/>{c.addFolder}</button>
        <button className={`nav-row ${activePanel === "schedules" ? "selected" : ""}`} data-testid="scheduled-tasks-nav"
          onClick={() => { setSidebarOpen(false); setDrawer(false); setActivePanel("schedules"); setExplorerOpen(false); }}>
          <History size={16}/>{lang === "zh" ? "计划任务" : "Scheduled tasks"}
        </button>
        {workspace && <button className="nav-row" data-testid="open-documents"
          onClick={() => { setSidebarOpen(false); setActivePanel("workspace"); setExplorerOpen(true); }}>
          <FolderOpen size={16}/>{lang === "zh" ? "浏览文件" : "Browse files"}
        </button>}
        {appsAvailable && <div className="sidebar-apps">
            {catalog.map(app => {
              const label = lang === "zh" ? app.name.zh || app.name.en : app.name.en;
              return <button key={app.id} className="nav-row installed-app" data-app-id={app.id}
                disabled={openingApps} title={label} onClick={() => void openApps(app.id)}>
                {app.icon ? <img alt="" width="18" height="18" src={app.icon}/> : <LayoutGrid size={16}/>}
                <span>{label}</span>
              </button>;
            })}
            <button className="nav-row apps-trigger" data-testid="apps-action" disabled={openingApps}
              onClick={() => void openApps()}>
              <LayoutGrid size={16}/>{lang === "zh" ? "管理应用" : "Manage apps"}
            </button>
        </div>}
        {state.workspaces.length > 0 && <div className="side-label"><span>{c.projects}</span></div>}
        <div className="project-list">
          {state.workspaces.length ? (
            state.workspaces.map((w) => (
              <button
                key={w.id}
                className={`project-row ${workspace === w.id ? "selected" : ""}`}
                onClick={async () => {
                  if (!(await changeWorkspace(w.id))) return;
                  setDrawer(false);
                  setExplorerOpen(true);
                  setSidebarOpen(false);
                }}
              >
                <Folder size={15} />
                <span title={w.path}>
                  {w.name || w.path}
                </span>
                {workspace === w.id && <span className="project-dot" />}
              </button>
            ))
          ) : null}
        </div>
        {tasks.length > 0 && <div className="side-label recents-label"><span>{c.recents}</span></div>}
        <div className="thread-list">
          {tasks.slice(0, 30).map((task) => (
            <button
              key={task.id}
              className={`thread-row ${selected === task.id ? "active" : ""}`}
              onClick={() => activateTask(task)}
              title={task.prompt}
              aria-label={taskLabel(task) + " · " + (c[task.status] || task.status)}
            >
              <span className={`task-status ${task.status}`} />
              <span>{taskLabel(task)}</span>
            </button>
          ))}
        </div>
      </aside>
      {sidebarOpen && (
        <button
          className="mobile-shade"
          aria-label={lang === "zh" ? "关闭菜单" : "Close menu"}
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <main className="main-column">
        <header className="topbar">
          {!docked && <button
            className="icon-button mobile-only"
            data-testid="menu" aria-expanded={sidebarOpen}
            onClick={() => toggleNavigation(true)}
            aria-label={lang === "zh" ? "菜单" : "Menu"}
          >
            <Menu size={18} />
          </button>}
          <div className="breadcrumbs">
            <span>{activePanel === "brain" ? c.brain : activePanel === "schedules" ? (lang === "zh" ? "计划任务" : "Scheduled tasks") : browsing ? c.files : nativeDocument ? (lang === "zh" ? "文档" : "Document") : current ? c.workspace : docked ? (lang === "zh" ? "主页" : "Home") : "Lite Cowork"}</span>
            {activePanel === "workspace" && current && (
              <>
                <ChevronRight size={13} />
                <span className="crumb-current">{taskLabel(current)}</span>
              </>
            )}
          </div>
          <div className="top-actions">
            {(nativeDocument || current || activePanel === "brain") && <><button className="top-action" title={lang === "zh" ? "打开文件" : "Open file"} aria-label={lang === "zh" ? "打开文件" : "Open file"} disabled={openingNativeFile} onClick={() => void openNativeFile()}>
              <FolderOpen size={17} /><span>{lang === "zh" ? "打开文件" : "Open file"}</span>
            </button>
            <button
              className="top-action new-document-trigger"
              title={lang === "zh" ? "新建文档" : "New document"}
              aria-label={lang === "zh" ? "新建文档" : "New document"}
              onClick={chooseFormat}
            >
              <FilePlus2 size={17} />
              <span>{lang === "zh" ? "新建文档" : "New document"}</span>
            </button>
            </>}
            <button
              className="icon-button"
              data-testid="open-settings"
              aria-label={c.settings}
              title={c.settings}
              onClick={() => void openSettings()}
            >
              <Settings2 size={17} />
            </button>
          </div>
        </header>
        {(error || workspaceError) && (
          <div className="toast">
            <span>{[error, workspaceError].filter(Boolean).map(localizeError).join(" ")}</span>
            {workspaceError && state?.local && (
              <button
                disabled={restoringDefaultWorkspace}
                onClick={() => void restoreDefaultWorkspace()}
              >
                {restoringDefaultWorkspace
                  ? lang === "zh" ? "正在恢复…" : "Restoring…"
                  : lang === "zh" ? "恢复默认" : "Restore default"}
              </button>
            )}
            <button onClick={() => { setError(""); setWorkspaceError(""); }}>
              <X size={14} />
            </button>
          </div>
        )}
        <section className={`workspace-content ${file ? "document-open" : ""}`} onDragOver={(event) => event.preventDefault()} onDrop={(event) => void dropLocalFile(event)}>
          {nativeDocument ? (
            <Suspense fallback={<div className="viewer-loading">{c.loading}</div>}>
              <FileViewer workspace="" path={nativeDocument.name} nativeDocument={nativeDocument}
                onNativeSaved={(saved: NativeDocument) => { setNativeDocument(saved); void loadRecentFiles(); }}
                onDirtyChange={setNativeDirty}
                onClose={() => {setNativeDirty(false); setNativeDocument(null);}} />
            </Suspense>
          ) : file ? (
            <div className="viewer-shell">
              <Suspense
                fallback={<div className="viewer-loading">{c.loading}</div>}
              >
                <FileViewer
                  workspace={workspace}
                  path={file}
                  task={
                    !workspaceFile &&
                    current &&
                    (current.status === "done" || current.status === "applied" || current.status === "rejected")
                      ? current.id
                      : undefined
                  }
                  onClose={() => {
                    setFile("");
                    setWorkspaceFile(false);
                    setWorkspaceDocumentDirty(false);
                  }}
                  onDirtyChange={setWorkspaceDocumentDirty}
                  onSaved={(path, useWorkspaceFile = false) => {
                    setFile(path);
                    setWorkspaceFile(useWorkspaceFile);
                    setFiles((old) =>
                      old.includes(path) ? old : [...old, path],
                    );
                    if (useWorkspaceFile) refreshWorkspaceFiles(workspace);
                  }}
                />
              </Suspense>
            </div>
          ) : activePanel === "brain" ? (
            <Suspense
              fallback={<div className="viewer-loading">{c.loading}</div>}
            >
              <BrainPanel
                workspace={workspace}
                skills={state.skills}
                onClose={() => setActivePanel("workspace")}
              />
            </Suspense>
          ) : activePanel === "schedules" ? (
            <ScheduledTasks lang={lang} onClose={() => setActivePanel("workspace")} />
          ) : !current ? (
            <div className="home-view file-first-home">
              <div className="hero">
                <h1>{lang === "zh" ? "从一个文件开始" : "Start with a file"}</h1>
                <p>{lang === "zh" ? "输入任务，或拖入文件在本地编辑。" : "Describe a task or drop a file to edit it locally."}</p>
              </div>
              <div className="file-first-actions">
                <button data-testid="open-native-file" className="primary-button" aria-keyshortcuts="Control+O" disabled={openingNativeFile} onClick={() => void openNativeFile()}><FolderOpen size={17}/>{lang === "zh" ? "打开文件" : "Open file"}<kbd aria-hidden="true">Ctrl O</kbd></button>
                <button data-testid="new-native-draft" className="secondary-button" onClick={chooseFormat}><FilePlus2 size={17}/>{lang === "zh" ? "新建文档" : "New document"}</button>
                <button data-testid="schedule-task-home" className="secondary-button" onClick={() => setActivePanel("schedules")}><History size={17}/>{lang === "zh" ? "计划任务" : "Schedule a task"}</button>
              </div>
              <div className="home-ai-heading">
                <Bot size={18} />
                {lang === "zh" ? "让 AI 处理文件" : "Ask AI to work on files"}
              </div>
              <div className="ai-task-reveal" data-testid="task-entry-home">
                <Composer c={c} workspace={workspace} workspaces={state.workspaces} onWorkspace={changeWorkspace} prompt={prompt} setPrompt={handleType} onSubmit={submit} busy={busy} state={state} suggestions={suggestions} insertSuggestion={insertSuggestion} files={files} input={input} attachment={activeComposerAttachment} onSelectAttachment={selectComposerAttachment} onRemoveAttachment={clearComposerAttachment} skill={skill} setSuggestions={setSuggestions} onAddWorkspace={addWorkspace} />
                {!prompt && !busy && <div className="task-entry-chips">
                  {taskChips[lang].map(chip => <button type="button" key={chip.key} className="task-chip"
                    data-testid={`task-chip-${chip.key}`} onClick={() => void runTaskEntry(chip.prompt)}>{chip.label}</button>)}
                </div>}
              </div>
              {recentFiles.length > 0 && !prompt && (
                <div className="file-first-recent" data-testid="recent-files">
                  <header><b>{lang === "zh" ? "最近文件" : "Recent files"}</b></header>
                  {recentFiles.map((recent) => <button data-testid="recent-file-open" key={recent.id} title={recent.name} onClick={() => void openRecentFile(recent)}><FileText size={15}/><span>{recent.name}</span><ChevronRight size={15}/></button>)}
                </div>
              )}

              {latestTask && !prompt && (
                <button className="continue-task" data-testid="continue-task" onClick={() => activateTask(latestTask)}>
                  <History size={16}/>
                  <span>
                    <b>{lang === "zh" ? "继续上次任务" : "Continue last task"}</b>
                    <span>{state.workspaces.find(w => w.id === latestTask.workspace)?.name} · {taskLabel(latestTask)}</span>
                  </span>
                  <small>{latestTask.status === "done" && latestTask.changes.length
                    ? (lang === "zh" ? "待审核" : "Review changes") : c[latestTask.status]}</small>
                  <ChevronRight size={16}/>
                </button>
              )}
            </div>
          ) : (
            <div className="thread-view">
              <div className="thread-scroll" onScroll={({currentTarget: pane}) => {
                followThread.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
              }}>
                <div className="thread-request">
                  <div className="request-copy">
                    <div className="request-meta">
                      <b>{c.user}</b>
                      <span>
                        {new Date(current.created).toLocaleString(
                          lang === "zh" ? "zh-CN" : "en-US",
                          { dateStyle: "medium", timeStyle: "short" },
                        )}
                      </span>
                    </div>
                    <p>{current.prompt}</p>
                    {current.skill && (
                      <span className="skill-pill">
                        <Blocks size={12} />
                        {current.skill}
                      </span>
                    )}
                    {current.engine !== "local" && ["applied", "rejected", "error", "cancelled"].includes(current.status) && (
                      <button className="repeat-task-button" data-testid="repeat-ai-task" onClick={() => prepareAgain(current)}>
                        <RefreshCw size={14}/>
                        {current.status === "applied" ? (lang === "zh" ? "再做一次" : "Do it again")
                          : (lang === "zh" ? "编辑后重试" : "Edit and retry")}
                      </button>
                    )}
                  </div>
                </div>
                <div className={`agent-card ${current.status}`}>
                  <div className="agent-card-head">
                    <div className="agent-status" role="status">
                      <b>
                        {current.engine === "local" ? "Lite Cowork" : current.engine === "claude" ? "Claude Code" : "Codex"}
                      </b>
                      <span>
                        <i className={`status-dot ${current.status}`} />
                        {c[current.status] || current.status}
                      </span>
                    </div>
                    {tools.length > 0 && (
                      <button
                        className="tool-toggle"
                        aria-expanded={showTools}
                        onClick={() => setToolsTask(showTools ? null : current.id)}
                      >
                        <Wrench size={13} />
                        {c.toolDetails}
                        <span>{tools.length}</span>
                        {showTools ? (
                          <ChevronDown size={13} />
                        ) : (
                          <ChevronRight size={13} />
                        )}
                      </button>
                    )}
                  </div>
                  {tools.length > 0 && showTools && (
                    <div className="tool-events">
                        <div className="tool-list">
                          {tools.map((item) => (
                            <div key={item.seq} className="tool-event">
                              <span className="tool-bullet" />
                              <code>{serviceText(item.text)}</code>
                            </div>
                          ))}
                        </div>
                    </div>
                  )}
                  {output && (
                    <Suspense
                      fallback={<div className="agent-output">{serviceText(output)}</div>}
                    >
                      <ReplyRenderer content={serviceText(output)} />
                    </Suspense>
                  )}
                  {current.error && (
                    <div className="task-error">
                      <X size={14} />
                      {localizeError(current.error)}
                    </div>
                  )}
                  {current.changes.length > 0 && (
                    <div className="change-strip" aria-busy={reviewing === current.id}>
                      <span>
                        <FileText size={14} />
                        {current.changes.length} {lang === "en" && current.changes.length === 1 ? "change" : c.changes}
                      </span>
                      {current.status === "done" && <p className="review-instructions">
                        {lang === "zh" ? "先点文件名查看改动。批准后才会写入工作文件夹。" : "Open a file below to review it. Changes are saved only when you approve."}
                      </p>}
                      <div className="review-files">
                        {current.changes.map((change) => (
                          <button
                            key={change.path}
                            title={change.path}
                            onClick={() => showFile(change.path, true)}
                          >
                            <i className={`change-dot ${change.kind}`} />
                            {change.path}
                            <small>{lang === "zh" ? ({added:"新增",modified:"修改",deleted:"删除"})[change.kind] : change.kind}</small>
                          </button>
                        ))}
                      </div>
                      {current.status === "done" && conflicts.has(current.id) && (
                        <section className="review-conflict" role="alert" data-testid="review-conflict">
                          <b>{lang === "zh" ? "文件已在外部更改，未覆盖。" : "Files changed outside this task. Nothing was overwritten."}</b>
                          <p>{lang === "zh" ? "检查当前文件，再拒绝旧建议并按最新内容重新提交。" : "Check the current files, reject this proposal, then start again with the latest version."}</p>
                          <button onClick={() => { setFile(""); setWorkspaceFile(false); setDrawer(true); }}>
                            <FolderOpen size={14}/>{lang === "zh" ? "查看当前文件" : "Browse current files"}
                          </button>
                        </section>
                      )}
                      {current.status === "done" ? (
                        <div className="review-actions">
                          <button
                            className="apply-button"
                            data-testid="apply-changes"
                            disabled={!!reviewing || conflicts.has(current.id)}
                            onClick={() => void decideChanges(current, "apply")}
                          >
                            <Check size={14} />{c.apply}
                          </button>
                          <button
                            className="reject-button"
                            data-testid="reject-changes"
                            disabled={!!reviewing}
                            onClick={() => void decideChanges(current, "reject")}
                          >
                            <X size={14} />{c.reject}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  )}
                  <TaskUsage key={current.id} task={current} events={currentEvents} lang={lang} />
                </div>
                <div ref={endRef} />
              </div>
              <div className="thread-composer">
                <Composer
                  c={c}
                  workspace={workspace}
                  workspaces={state.workspaces}
                  onWorkspace={changeWorkspace}
                  prompt={prompt}
                  setPrompt={handleType}
                  onSubmit={submit}
                  onStop={!isTerminal(current.status) ? async () => {
                    try {
                      await api.cancel(current.id);
                      await loadState();
                    } catch (e) {
                      setError(e instanceof Error ? e.message : "Unable to stop task");
                    }
                  } : undefined}
                  busy={busy}
                  state={state}
                  suggestions={suggestions}
                  insertSuggestion={insertSuggestion}
                  files={files}
                  input={input}
                  attachment={activeComposerAttachment}
                  onSelectAttachment={selectComposerAttachment}
                  onRemoveAttachment={clearComposerAttachment}
                  skill={skill}
                  setSuggestions={setSuggestions}
                  onAddWorkspace={addWorkspace}
                  compact
                />
              </div>
            </div>
          )}
        </section>
      </main>
      {browsing && (
        <WorkspaceFileTree
          lang={lang}
          title={c.files}
          workspaceName={state.workspaces.find((item) => item.id === workspace)?.name || c.workspace}
          files={workspaceDrawerFiles}
          selectedPath={workspaceFile ? file : ""}
          searchQuery={workspaceSearch}
          searchPlaceholder={c.searchPlaceholder}
          emptyMessage={c.noFiles}
          emptySearchMessage={lang === "zh" ? "没有匹配的文件" : "No matching files"}
          clearSearchLabel={lang === "zh" ? "清除搜索" : "Clear search"}
          uploadLabel={c.importWorkspace}
          onSearchChange={setWorkspaceSearch}
          onClearSearch={() => setWorkspaceSearch("")}
          onUpload={() => fileInput.current?.click()}
          onClose={() => {
            setExplorerOpen(false);
            requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(
              wide && pinned ? '[data-testid="open-documents"]' : '[data-testid="menu"]',
            )?.focus({ preventScroll: true }));
          }}
          onSelect={(path) => showFile(path)}
        />
      )}
      {drawer && (
        <aside
          className={`artifact-drawer ${file && !workspaceFile ? "preview-open" : ""} ${drawerExpanded ? "expanded" : ""}`}
        >
          <div className="drawer-head">
            <button type="button" className="files-back" onClick={() => { setDrawer(false); setDrawerExpanded(false); }}>
              <ArrowLeft size={16} aria-hidden="true" />{lang === "zh" ? "返回" : "Back"}
            </button>
            <div>
              <span className="drawer-kicker">
                {current ? c.artifactsTitle : c.files}
              </span>
              <b>
                {state.workspaces.find((w) => w.id === workspace)?.name ||
                  c.workspace}
              </b>
            </div>
            <button
              className="drawer-expand"
              title={drawerExpanded ? c.collapsePreview : c.expandPreview}
              aria-label={drawerExpanded ? c.collapsePreview : c.expandPreview}
              onClick={() => setDrawerExpanded((value) => !value)}
            >
              {drawerExpanded ? (
                <Minimize2 size={16} />
              ) : (
                <Maximize2 size={16} />
              )}
            </button>
          </div>
          <div className="drawer-tools">
            <label className="drawer-search">
              <Search size={14} />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={c.searchPlaceholder}
              />
            </label>
            {search && (
              <button
                className="icon-button"
                data-testid="clear-drawer-search"
                title={lang === "zh" ? "清除搜索" : "Clear search"}
                aria-label={lang === "zh" ? "清除搜索" : "Clear search"}
                onClick={() => setSearch("")}
              >
                <X size={15} />
              </button>
            )}
            <button onClick={() => fileInput.current?.click()} title={c.importWorkspace}>
              <Plus size={15} />
            </button>
          </div>
          <div className="drawer-file-list">
            {drawerChanges.length ? (
              <>
                <div className="drawer-section-label">
                  {c.changes.toUpperCase()}
                </div>
                {drawerChanges.map((x) => (
                  <button
                    key={x.path}
                    className={`file-row ${file === x.path ? "active" : ""}`}
                    onClick={() => showFile(x.path, true)}
                  >
                    <FileText size={15} />
                    <span>{x.path}</span>
                    <i className={`change-dot ${x.kind}`} />
                  </button>
                ))}
              </>
            ) : (
              <div className="drawer-empty">
                <FolderOpen size={20} />
                {drawerQuery
                  ? lang === "zh"
                    ? "没有匹配的文件"
                    : "No matching files"
                  : c.noFiles}
              </div>
            )}
          </div>
        </aside>
      )}
          <input
            ref={fileInput}
            hidden
            type="file"
            onChange={(e) => {
              void addFile(e.target.files?.[0]);
              e.currentTarget.value = "";
            }}
          />
      {modal === "new-document" && (
        <dialog className="format-picker" aria-labelledby="format-title"
          ref={node => { if (node && !node.open) node.showModal(); }}
          onCancel={e => { e.preventDefault(); if (!creating) setModal(null); }}
          onClick={e => { if (e.target === e.currentTarget && !creating) setModal(null); }}>
          <div>
            <header>
              <h2 id="format-title">{c.newDocument}</h2>
              <button className="icon-button" disabled={creating} onClick={() => setModal(null)}
                aria-label={lang === "zh" ? "关闭" : "Close"}><X size={18}/></button>
            </header>
            {formats.map(({ext, icon: Icon, en, zh}) => (
              <button key={ext} className="format-option" disabled={creating}
                data-testid={"new-" + ext} onClick={() => void createNativeDraft(ext)}>
                <Icon size={22} className={"format-" + ext}/>
                {lang === "zh" ? zh : en}<small>.{ext}</small>
              </button>
            ))}
            {draftError && <p role="alert">{lang === "zh" ? "无法创建文档，请重试。" : "Couldn’t create the document. Please try again."}</p>}
          </div>
        </dialog>
      )}
      {modal === "search" && (
        <div
          className="modal-scrim"
          onMouseDown={(e) => e.target === e.currentTarget && setModal(null)}
        >
          <section className="search-modal">
            <div className="search-modal-input">
              <Search size={18} />
              <input
                autoFocus
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={c.searchPlaceholder}
              />
              <kbd>ESC</kbd>
            </div>
            {searchResults.tasks.length > 0 && (
              <>
                <div className="modal-label">{c.recents}</div>
                {searchResults.tasks.map((t) => (
                  <button
                    className="search-result"
                    key={t.id}
                    onClick={() => {
                      activateTask(t);
                      setModal(null);
                    }}
                  >
                    <History size={15} />
                    <span>{taskLabel(t)}</span>
                    <small>{new Date(t.created).toLocaleDateString(lang === "zh" ? "zh-CN" : "en-US")}</small>
                  </button>
                ))}
              </>
            )}
            {searchResults.files.length > 0 && (
              <>
                <div className="modal-label">{c.files}</div>
                {searchResults.files.map((f) => (
                  <button
                    className="search-result"
                    key={f}
                    onClick={() => {
                      showFile(
                        f,
                        !!current &&
                          (current.status === "done" ||
                            current.status === "applied" || current.status === "rejected"),
                      );
                      setModal(null);
                    }}
                  >
                    <FileText size={15} />
                    <span>{f}</span>
                  </button>
                ))}
              </>
            )}
            {!searchResults.tasks.length && !searchResults.files.length && (
              <div className="search-empty">{c.emptyTasks}</div>
            )}
          </section>
        </div>
      )}
      {modal === "settings" && (
        <ModalShell title={c.settingsTitle} close={() => setModal(null)}>
          <div className="settings-layout" data-testid="settings-layout">
            <nav className="settings-nav" aria-label={c.settingsSections}>
              <button
                type="button"
                data-testid="settings-section-general"
                aria-current={settingsSection === "general" ? "page" : undefined}
                className={settingsSection === "general" ? "selected" : ""}
                onClick={() => setSettingsSection("general")}
              >
                <Settings2 size={17} />
                <span>{c.settingsGeneral}</span>
              </button>
              <button
                type="button"
                data-testid="settings-section-ai"
                aria-current={settingsSection === "ai" ? "page" : undefined}
                className={settingsSection === "ai" ? "selected" : ""}
                onClick={() => setSettingsSection("ai")}
              >
                <Blocks size={17} />
                <span>{c.settingsAI}</span>
              </button>
              <button
                type="button"
                data-testid="settings-section-workspace"
                aria-current={settingsSection === "workspace" ? "page" : undefined}
                className={settingsSection === "workspace" ? "selected" : ""}
                onClick={() => setSettingsSection("workspace")}
              >
                <Folder size={17} />
                <span>{c.settingsWorkspace}</span>
              </button>
            </nav>
            <main className="settings-content">
              <header className="settings-page-head">
                <h3 id="settings-page-title">
                  {settingsSection === "general"
                    ? c.settingsGeneral
                    : settingsSection === "ai"
                      ? c.settingsAI
                      : c.settingsWorkspace}
                </h3>
                <p>
                  {settingsSection === "general"
                    ? c.settingsGeneralDescription
                    : settingsSection === "ai"
                      ? c.settingsAIDescription
                      : c.settingsWorkspaceDescription}
                </p>
              </header>
              {settingsSection === "general" && (
                <section
                  className="settings-content-body settings-general"
                  data-testid="settings-panel-general"
                  aria-labelledby="settings-page-title"
                >
                  <div className="settings-group language-group">
                    <div className="settings-label">
                      <span id="language-label">{c.language}</span>
                      <small>{c.languageHint}</small>
                    </div>
                    <div className="segmented" role="group" aria-labelledby="language-label">
                      {(["en", "zh"] as const).map((value) => (
                        <button key={value} type="button" data-testid={`language-${value}`}
                          lang={value === "zh" ? "zh-CN" : "en"}
                          aria-pressed={lang === value}
                          className={lang === value ? "selected" : ""}
                          onClick={() => setLang(value)}>
                          {value === "zh" ? "简体中文" : "English"}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="settings-group">
                    <div className="settings-label"><span>{c.appearance}</span></div>
                    <div className="segmented" role="group" aria-label={c.appearance}>
                      <button type="button" aria-pressed={theme === "light"}
                        className={theme === "light" ? "selected" : ""}
                        onClick={() => setTheme("light")}>
                        <Sun size={15} />{c.light}
                      </button>
                      <button type="button" aria-pressed={theme === "dark"}
                        className={theme === "dark" ? "selected" : ""}
                        onClick={() => setTheme("dark")}>
                        <Moon size={15} />{c.dark}
                      </button>
                    </div>
                  </div>
                  <div className="settings-group">
                    <div className="settings-label"><span>{c.agentEngine}</span></div>
                    <div className="segmented" role="group" aria-label={c.agentEngine}>
                      {allowedEngines.includes("claude") && <button type="button" data-testid="engine-claude" aria-pressed={engine === "claude"} className={engine === "claude" ? "selected" : ""} onClick={() => setEngine("claude")}>Claude Code</button>}
                      {allowedEngines.includes("codex") && <button type="button" data-testid="engine-codex" aria-pressed={engine === "codex"} className={engine === "codex" ? "selected" : ""} onClick={() => setEngine("codex")}>Codex</button>}
                    </div>
                  </div>
                </section>
              )}
              {settingsSection === "workspace" && (
                <section
                  className="settings-content-body"
                  data-testid="settings-panel-workspace"
                  aria-labelledby="settings-page-title"
                >
                  <div className="settings-group settings-tools">
                    <div className="settings-label"><span>{c.workspaceTools}</span></div>
                    <button type="button" className="secondary-button" data-testid="manage-skills" onClick={() => setModal("skills")}>
                      <Blocks size={15} />{lang === "zh" ? `管理技能 (${state.skills.filter((s) => s.enabled).length})` : `Manage skills (${state.skills.filter((s) => s.enabled).length})`}
                    </button>
                    <button type="button" className="secondary-button" data-testid="manage-memory" onClick={() => { setModal(null); setActivePanel("brain"); }}>
                      <Brain size={15} />{lang === "zh" ? "管理记忆" : "Manage memory"}
                    </button>
                  </div>
                  <div className="settings-group access-mode-group">
                    <div className="settings-label">
                      <span>{c.accessMode}</span>
                      {accessSaving && <small>{c.loading}</small>}
                    </div>
                    <select
                      className="access-mode-select"
                      aria-label={c.accessMode}
                      value={accessMode}
                      disabled={accessSaving || !accessLoaded}
                      onChange={(event) => void changeAccessMode(event.target.value as AccessMode)}
                    >
                      <option value="ask">{c.askMode}</option>
                      <option value="auto">{c.autoMode}</option>
                      <option value="full">{c.fullMode}</option>
                    </select>
                    <p className={`access-mode-description ${accessMode}`}>
                      {c[`${accessMode}Description`]}
                    </p>
                  </div>
                </section>
              )}
              {settingsSection === "ai" && (
                <section
                  className="settings-content-body"
                  data-testid="settings-panel-ai"
                  aria-labelledby="settings-page-title"
                >
                  <div className="settings-group provider-settings-group">
                    <ProviderSettings
                      key={settingsEpoch}
                      lang={lang}
                      config={providerConfig}
                      savedConfig={savedProviderConfig}
                      legacyKey={legacyKey}
                      ready={state.settings?.ready ?? state.ready}
                      busy={settingsBusy}
                      status={settingsStatus}
                      onConfig={(next) => {
                        setProviderConfig(next);
                        setSettingsStatus(null);
                      }}
                      onSave={saveProviderSettings}
                      onVerify={verifyOpenRouterKey}
                      onTest={testProviderSettings}
                      onClear={clearProviderSettings}
                    />
                  </div>
                </section>
              )}
            </main>
          </div>
          <div className="settings-footer">
            <ShieldCheck size={15} />
            {c.localOnly}
          </div>
        </ModalShell>
      )}
      {modal === "skills" && <Skills skills={state.skills} refresh={loadState} close={() => setModal(null)} />}
    </div>
    </EditorLanguage.Provider>
  );
}

function Composer({
  c,
  workspace,
  workspaces,
  onWorkspace,
  prompt,
  setPrompt,
  onSubmit,
  onStop,
  busy,
  state,
  suggestions,
  insertSuggestion,
  files,
  input,
  attachment,
  onSelectAttachment,
  onRemoveAttachment,
  skill,
  setSuggestions,
  onAddWorkspace,
  compact = false,
}: {
  c: typeof copy.en;
  workspace: string;
  workspaces: AppState["workspaces"];
  onWorkspace: (id: string) => void;
  prompt: string;
  setPrompt: (s: string) => void;
  onSubmit: () => void;
  onStop?: () => Promise<void>;
  busy: boolean;
  state: AppState;
  suggestions: "files" | "skills" | null;
  insertSuggestion: (v: string, k: "files" | "skills") => void;
  files: string[];
  input: React.RefObject<HTMLTextAreaElement>;
  attachment: File[] | null;
  onSelectAttachment: (file: File[], replace?:boolean) => void;
  onRemoveAttachment: (file: File) => void;
  skill: string;
  setSuggestions: (v: "files" | "skills" | null) => void;
  onAddWorkspace: () => void;
  compact?: boolean;
}) {
  const list =
    suggestions === "skills"
      ? state.skills.filter((s) => s.enabled && s.name.toLowerCase().includes(prompt.split("\n").at(-1)!.slice(1).toLowerCase()))
      : state.workspaces.length
        ? files
        : [];
  const [preview,setPreview] = useState<File|"all">();
  const selectPreview = (file?:File|"all") => {
    setPreview(file);
    if (!file) requestAnimationFrame(()=>input.current?.focus({preventScroll:true}));
  };
  const send = () => {
    if (attachment && attachment.length>1 && !skill) return setPreview("all");
    const report = attachment?.find(f=>/\.(csv|tsv|xlsx?|xlsm|xlsb|ods|txt|md|json|docx|pdf)$/i.test(f.name));
    if (report && !skill) setPreview(report);
    else onSubmit();
  };
  const hasWorkspace = !!workspace;
  const composerFileInput = useRef<HTMLInputElement>(null);
  const [stopping, setStopping] = useState(false);
  const [voiceHint, setVoiceHint] = useState(false);
  const zh = c.skills === "技能";
  const voiceLabel = zh ? "Windows 语音输入" : "Windows voice typing";
  useEffect(() => {
    if (!voiceHint) return;
    const timer = window.setTimeout(() => setVoiceHint(false), 8000);
    return () => window.clearTimeout(timer);
  }, [voiceHint]);
  return (
    <div data-voice-composer="main"
      onDragOver={e=>{
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        if (!busy) e.currentTarget.dataset.dropping = "true";
      }}
      onDragLeave={e=>{
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) delete e.currentTarget.dataset.dropping;
      }}
      onDrop={e=>{
        e.preventDefault();
        e.stopPropagation();
        delete e.currentTarget.dataset.dropping;
        if (!busy && e.dataTransfer.files.length) onSelectAttachment?.(Array.from(e.dataTransfer.files));
      }} className={`composer-card ${compact ? "compact" : ""}`}>
      <div className="composer-input-wrap" title={c.command}>
        <textarea
          ref={input}
          data-voice-draft=""
          aria-label={c.placeholder}
          rows={2}
          value={prompt}
          onChange={(e) => { setVoiceHint(false); setPrompt(e.target.value); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              if (!onStop && !e.repeat) send();
            }
            if (e.key === "Escape") setSuggestions(null);
          }}
          placeholder={hasWorkspace ? c.placeholder : c.startHere}
        />
        {suggestions === "skills" && !list.length && <div className="suggestions" role="status">{c.skills === "技能" ? "未找到匹配的技能" : "No matching skills"}</div>}
        {suggestions && list.length > 0 && (
          <div className="suggestions">
            {list.slice(0, 7).map((item: any) => (
              <button
                key={suggestions === "skills" ? item.name : item}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() =>
                  insertSuggestion(
                    suggestions === "skills" ? item.name : item,
                    suggestions,
                  )
                }
              >
                {suggestions === "skills" ? (
                  <SkillIcon name={item.name} size={16} />
                ) : (
                  <FileText size={14} />
                )}
                <span>{suggestions === "skills" ? item.name : item}</span>
                {suggestions === "skills" && <small>{item.description}</small>}
              </button>
            ))}
          </div>
        )}
        {!compact && !hasWorkspace && (
          <button className="choose-project" onClick={onAddWorkspace}>
            <Plus size={14} />
            {c.addFolder}
          </button>
        )}
      </div>
      {!!attachment?.length && prompt.trim() && (state.docker || attachment.every(file => /\.(txt|md|csv|tsv|json|docx|xlsx|pptx|png|jpe?g|gif|webp)$/i.test(file.name))) && <button className="report-action" type="button" disabled={busy || !workspace} onClick={onSubmit}>
        {zh?"将全部附件发送给 AI":"Send all attachments to AI"}
      </button>}
      {!!attachment?.length && <ReportFiles useCopies={copies=>{onSelectAttachment?.(copies,true);setPrompt("");selectPreview()}} open={preview} select={selectPreview} files={attachment} zh={zh} prompt={prompt} busy={busy} remove={onRemoveAttachment} />}
      {voiceHint && <div role="status" className="voice-hint">{zh
        ? "如未打开语音输入，请按 Win + H。Windows 使用在线语音识别，发送前请检查草稿。"
        : "If voice typing doesn’t open, press Win + H. Windows uses online speech recognition. Review before sending."}</div>}
      <div className="composer-toolbar">
        <div className="composer-left">
          <button
            className="attach-button"
            onClick={() => {
              if (composerFileInput.current) composerFileInput.current.value = "";
              composerFileInput.current?.click();
            }}
            disabled={busy}
            aria-label={c.attach} title={c.attach}
          >
            <Paperclip size={18} />
          </button>

          {workspaces.length > 0 && <>
            <select
              className="workspace-select"
              value={workspace}
              onChange={(e) => onWorkspace(e.target.value)}
              aria-label={c.workspace}
            >
              <option value="">{c.select}</option>
              {workspaces.map((w) => (
                <option value={w.id} key={w.id}>{w.name}</option>
              ))}
            </select>
          </>}
        </div>
        <div className="composer-right">
          <button type="button" className="voice-button" data-voice-type="" disabled={busy}
            aria-label={voiceLabel} title={voiceLabel + " (Win + H)"}
            onMouseDown={e => e.preventDefault()}
            onClick={() => { input.current?.focus({preventScroll: true}); setVoiceHint(true); }}>
            <Mic size={18}/>
          </button>
          {onStop ? (
            <button type="button" className="send-button stop-button" title={c.stop} aria-label={c.stop}
              disabled={stopping} onClick={async () => {
                if (stopping) return;
                setStopping(true);
                try { await onStop(); } finally { setStopping(false); }
              }}>
              <Square size={16} fill="currentColor" aria-hidden="true" />
            </button>
          ) : (
            <button type="button" className="send-button" aria-label={c.run} title={c.run}
              disabled={!prompt.trim() || !workspace || busy} onClick={send}>
              {busy ? <LoaderCircle size={16} className="spin" /> : <ArrowUp size={23} aria-hidden="true" />}
            </button>
          )}
        </div>
      </div>
      <div className="composer-hints">
        <span>
          {skill ? (
            <>
              <Blocks size={12} />
              {skill} ·{" "}
            </>
          ) : null}
          {c.command}
        </span>
        <kbd>Shift + Enter {zh ? "换行" : "for new line"}</kbd>
      </div>
      <input
        ref={composerFileInput}
        hidden
        type="file" multiple
        onChange={(event) => {
          const picked = Array.from(event.currentTarget.files || []);
          event.currentTarget.value = "";
          if (picked.length) onSelectAttachment(picked);
        }}
      />
    </div>
  );
}
function ModalShell({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  const t = useEditorText();
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [close]);
  return (
    <div
      className="modal-scrim"
      onMouseDown={(e) => e.target === e.currentTarget && close()}
    >
      <section className="modal-card" role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-head">
          <h2>{title}</h2>
          <button className="icon-button" onClick={close} aria-label={t("Close", "关闭")}>
            <X size={17} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}
export default App;


const formats = [
  {ext: "docx", icon: FileText, en: "Word document", zh: "Word 文档"},
  {ext: "xlsx", icon: FileSpreadsheet, en: "Excel workbook", zh: "Excel 工作簿"},
  {ext: "pptx", icon: Presentation, en: "PowerPoint presentation", zh: "PowerPoint 演示文稿"},
  {ext: "md", icon: FileCode2, en: "Markdown", zh: "Markdown 文档"},
] as const;
type DraftFormat = typeof formats[number]["ext"];

async function blankDocument(ext: DraftFormat, lang: Lang): Promise<NativeDocument> {
  const name = (lang === "zh" ? "未命名." : "Untitled.") + ext;
  if (ext === "md") return { documentId: "", name, content: "", mimeType: "text/markdown" };
  const mime = {docx: "wordprocessingml.document", xlsx: "spreadsheetml.sheet", pptx: "presentationml.presentation"};
  const mimeType = "application/vnd.openxmlformats-officedocument." + mime[ext];
  let bytes: Uint8Array;
  if (ext === "docx") {
    bytes = await (await import("./word")).makeWord("blank", lang);
  } else {
    const url = ext === "xlsx" ? new URL("./templates/blank.xlsx", import.meta.url)
      : new URL("./templates/blank.pptx", import.meta.url);
    const response = await fetch(url);
    if (!response.ok) throw new Error("Missing template");
    bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes[0] !== 80 || bytes[1] !== 75) throw new Error("Invalid template");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { documentId: "", name, content: btoa(binary), mimeType };
}
