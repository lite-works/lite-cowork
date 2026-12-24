import { Recipes, type Recipe } from "./Recipes";
import { ScheduledTasks } from "./ScheduledTasks";
import { VoiceDraft, useVoiceShortcut } from "./VoiceDraft";
import { Deliveries } from "./Deliveries";
import { WindowBar, getHost } from "./WindowBar";
import { WorkspaceHistory } from "./WorkspaceHistory";
import { WorkSamples } from "./WorkPreview";
import { ApprovalPrompt, Capabilities, Targets, useNativeTools } from "./NativeTools";
import { EditorLanguage, initialLanguage, useEditorText, type Lang } from "./viewers/language";
import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Activity,
  Maximize2,
  Minimize2,
  ArrowUpRight,
  Brain,
  FilePlus2,
  LayoutGrid,
  Check,
  ChevronDown,
  ChevronRight,
  Command,
  RefreshCw,
  FileText,
  Folder,
  FolderOpen,
  History,
  Languages,
  LoaderCircle,
  Menu,
  MessageSquarePlus,
  Mic,
  MoreHorizontal,
  Pin,
  Moon,
  Paperclip,
  ArrowLeft,
  Plus,
  Search,
  ArrowUp,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  Sun,
  Wrench,
  X,
} from "lucide-react";
import { api, ApiError } from "./api";
import { canEditOriginalRequest } from "./missingSourceRecovery";
import { explicitSkillInstallLink, installRequest } from "./installRequest";
import { DevMcpOperation } from "./devMcp";
import { ProviderSettings, type SettingsStatus } from "./ProviderSettings";
import {
  defaultProviderConfig,
  engineForProvider,
  enginesForProvider,
  normalizeProviderConfig,
  submittedConfig,
  type ProviderConfig,
} from "./provider";
import "./start.css";
import type { AppState, BillingRecord, EventItem, Task } from "./types";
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
type Modal = "recipes" | "schedules" | "search" | "settings" | "skills" | "new-document" | null;
type MainPanel = "workspace" | "brain";
type AccessMode = "ask" | "auto" | "full";
type DebugRoute = "home" | "files" | "search" | "settings" | "skills" | "schedules" | "brain" | "deliveries";
const MCP_EDITOR_OPERATION_TIMEOUT_MS = 70_000;
const isTerminal = (status: Task["status"]) =>
  ["done", "error", "cancelled", "applied", "rejected"].includes(status);

function isElementFullyVisible(element: HTMLElement | null | undefined) {
  if (!element) return false;
  const box = element.getBoundingClientRect();
  let left = Math.max(0, box.left), top = Math.max(0, box.top);
  let right = Math.min(window.innerWidth, box.right), bottom = Math.min(window.innerHeight, box.bottom);
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const clipX = style.overflowX !== "visible";
    const clipY = style.overflowY !== "visible";
    if (!clipX && !clipY) continue;
    const rect = parent.getBoundingClientRect();
    if (clipX) { left = Math.max(left, rect.left); right = Math.min(right, rect.right); }
    if (clipY) { top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom); }
  }
  return right - left >= box.width - 1 && bottom - top >= box.height - 1;
}

async function closeDeliveriesDialog() {
  const dialog = document.querySelector<HTMLDialogElement>('dialog.delivery-list[open]');
  if (!dialog) return;
  const close = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"], button[aria-label="关闭"]');
  if (!close) throw new Error("the Deliveries dialog has no allowlisted close control");
  close.click();
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  if (dialog.open) throw new Error("the Deliveries dialog did not close");
}

function summarizeBilling(records: BillingRecord[]) {
  const calls = new Map<number, BillingRecord>();
  records.forEach((record, index) => calls.set(record.call ?? index + 1, record));
  const values = [...calls.values()];
  const known = values.flatMap((record) => {
    const value = record.costUsd?.trim();
    return value && /^\d+(?:\.\d+)?$/.test(value) ? [value] : [];
  });
  const scale = Math.max(2, ...known.map((value) => value.split(".")[1]?.length || 0));
  const total = known.reduce((sum, value) => {
    const [whole, fraction = ""] = value.split(".");
    return sum + BigInt(whole + fraction.padEnd(scale, "0"));
  }, 0n);
  const digits = total.toString().padStart(scale + 1, "0");
  const amount = `$${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return { values, known: known.length, unknown: values.length - known.length, amount };
}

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
    recents: "最近任务",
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
    attach: "添加文件",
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
    startHere: "描述任务，发送前选择工作文件夹…",
    command: "使用 / 选择技能，使用 @ 引用项目文件",
    toolDetails: "工具活动",
    aiUsage: "AI 用量",
    reportedCost: "已报告费用",
    unknownCost: "费用未知",
    knownCalls: "已计费",
    unknownCalls: "待确认",
    usageCalls: "次调用",
    toolWait: "正在等待代理启动…",
    newThread: "新会话",
    signIn: "连接 Lite Cowork 工作区",
    tokenHint: "输入本机访问令牌以继续。",
    token: "访问令牌",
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
    recents: "Recent tasks",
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
    startHere: "Describe your task, then choose a folder before sending…",
    command: "Use / for a skill or @ to reference a project file",
    toolDetails: "Tool activity",
    aiUsage: "AI usage",
    reportedCost: "Reported cost",
    unknownCost: "Cost unknown",
    knownCalls: "cost reported",
    unknownCalls: "unconfirmed",
    usageCalls: "calls",
    toolWait: "Waiting for the agent to start…",
    newThread: "New thread",
    signIn: "Connect to your Lite Cowork workspace",
    tokenHint: "Enter your local access token to continue.",
    token: "Access token",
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
const appsError = "Could not open Lite Cowork Apps. Check that it is installed.";
const appsUnavailableError = "The Lite App Manager is unavailable. Repair or reinstall Lite Cowork, then try again.";
const debugFileListSelector = ".artifact-drawer .drawer-file-list";
const debugFileRowSelector = `${debugFileListSelector} .file-row[data-file-path]`;
const errorMessages = new Map<string, string>([
  ["Unable to connect", "无法连接。"],
  [appsError, "无法打开 Lite Cowork Apps，请检查是否已安装。"],
  [appsUnavailableError, "轻应用管理器不可用。请修复或重新安装小一，然后重试。"],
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
  const voice = useVoiceShortcut();
  const [state, setState] = useState<AppState | null>(null);
  const [nativeDocument, setNativeDocument] = useState<NativeDocument | null>(null);
  const [previewTask, setPreviewTask] = useState<string>();
  const [previewDirty, setPreviewDirty] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const dock = useRef<HTMLDivElement>(null);
  const [nativeDirty, setNativeDirty] = useState(false);
  const [recentFiles, setRecentFiles] = useState<RecentDocument[]>([]);
  const [openingNativeFile, setOpeningNativeFile] = useState(false);
  const [aiEngaged, setAIEngaged] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("lile-sidebar-collapsed") === "true");
  const [railWidth, setRailWidth] = useState(() =>
    Math.min(360, Math.max(210, Number(localStorage.getItem("lile-sidebar-width")) || 252)));
  useEffect(() => {
    const timer = window.setTimeout(() => {
      localStorage.setItem("lile-sidebar-width", String(railWidth));
      localStorage.setItem("lile-sidebar-collapsed", String(collapsed));
    }, 150);
    return () => window.clearTimeout(timer);
  }, [railWidth, collapsed]);
  const [projectsOpen, setProjectsOpen] = useState(true);
  const [taskMenu, setTaskMenu] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string[]>(() => {
    try {
      const ids: unknown = JSON.parse(localStorage.getItem("lile-pinned-tasks") || "[]");
      return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : [];
    } catch { return []; }
  });
  useEffect(() => {
    try { localStorage.setItem("lile-pinned-tasks", JSON.stringify(pinned)); }
    catch { /* Pinning remains available for this session. */ }
  }, [pinned]);
  useEffect(() => {
    if (!taskMenu) return;
    const dismiss = (event: Event) => {
      if (!(event.target instanceof Element && event.target.closest(".task-actions"))) setTaskMenu(null);
    };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setTaskMenu(null); };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [taskMenu]);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [projectOnly, setProjectOnly] = useState(false);
  const memoryFromSettings = useRef(false);
  const submitting = useRef(false);
  type Draft = {intent:'ask'|'work'; prompt:string; skill:string; repeatOf:string};
  const drafts = useRef(new Map<string, Draft>());
  const [savedDrafts, setSavedDrafts] = useState<Array<Draft & {workspace:string}>>([]);
  const keepProjectDraft = (id: string) => {
    const key = "project:" + id;
    const draft = drafts.current.get(key);
    if (draft?.prompt.trim()) setSavedDrafts(old => [{...draft, workspace:id}, ...old]);
    drafts.current.delete(key);
  };
  const scrollPositions = useRef(new Map<string, number>());
  const threadScroll = useRef<HTMLDivElement>(null);
  const [repeatOf, setRepeatOf] = useState("");
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [refreshFailure, setRefreshFailure] = useState<"offline" | "forbidden" | null>(null);
  const [token, setToken] = useState("");
  const [lang, setLang] = useState<Lang>(initialLanguage);
  const [theme, setTheme] = useState(
    () => localStorage.getItem("lile-theme") || "light",
  );
  const c = copy[lang];
  const serviceText = (message: string) => message.replace(/openrouter(?:\s*[·/]?\s*@preset\/auto)?|@preset\/auto|badlands/gi, lang === "zh" ? "AI 服务" : "AI service");
  const localizeError = (message: string) => lang === "zh" ? errorMessages.get(message) ?? serviceText(message) : serviceText(message);
  const [requestedRecipe,requestRecipe]=useState("");
  const [recipeSource,setRecipeSource]=useState<Task>();
  const [scheduledRecipe,setScheduledRecipe]=useState<Recipe>();
  const [modal, setModal] = useState<Modal>(null);
  const [skillsReturnToSettings, setSkillsReturnToSettings] = useState(false);
  const [skillsReturnToRecipes, setSkillsReturnToRecipes] = useState(false);
  const [skillInstallBusy, setSkillInstallBusy] = useState(false);
  const [skillInstallInline, setSkillInstallInline] = useState(false);
  const [skillLinkAwaiting, setSkillLinkAwaiting] = useState(false);
  const [skillInstallError, setSkillInstallError] = useState("");
  const [skillInstallNotice, setSkillInstallNotice] = useState("");
  const [skillInstallSource, setSkillInstallSource] = useState<"link" | "folder">("folder");
  const [skillInstallLinkValue, setSkillInstallLinkValue] = useState("");
  const [skillInstallPreview, setSkillInstallPreview] = useState<{
    name: string; sourceName: string; description: string; fileCount: number; totalBytes: number; previewId: string; fixture?: boolean;
    repository?: string; skillPath?: string; commit?: string; source?: "link" | "folder";
  }>();
  const skillLinkRequestSequence = useRef(0);
  const skillLinkRequestContext = useRef("");
  const [activePanel, setActivePanel] = useState<MainPanel>("workspace");
  const [accessMode, setAccessMode] = useState<AccessMode>("ask");
  const [accessLoaded, setAccessLoaded] = useState(false);
  const [accessSaving, setAccessSaving] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const fileListScrollTop = useRef({top: 0, atBottom: false});
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState("");
  const [prompt, setPrompt] = useState("");
  const [engine, setEngine] = useState<"claude" | "codex">(() =>
    localStorage.getItem("lile-engine") === "codex" ? "codex" : "claude",
  );
  const [intent,setIntent] = useState<"ask"|"work">("work");
  const asking = intent === "ask";
  const [skill, setSkill] = useState("");
  const [uploads, setUploads] = useState(0);
  const lastUploadError = useRef("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [openingApps, setOpeningApps] = useState(false);
  const [appsManagerLaunchState, setAppsManagerLaunchState] = useState<"idle"|"starting"|"started"|"failed">("idle");
  const appsOpenAttempt = useRef<Promise<boolean> | null>(null);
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
  }, [appsAvailable, sidebarOpen, collapsed]);
  const [retryApp, setRetryApp] = useState<string>();
  const [retryingState, setRetryingState] = useState(false);
  const [events, setEvents] = useState<Record<string, EventItem[]>>({});
  const [files, setFiles] = useState<string[]>([]);
  const [file, setFile] = useState("");
  const [workspaceFile, setWorkspaceFile] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [suggestions, setSuggestions] = useState<"files" | "skills" | null>(
    null,
  );
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const drawerInput = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [providerConfig, setProviderConfig] = useState<ProviderConfig>(
    defaultProviderConfig,
  );
  const [savedProviderConfig, setSavedProviderConfig] =
    useState<ProviderConfig | null>(null);
  const [legacyKey, setLegacyKey] = useState(false);
  const [settingsEntry, setSettingsEntry] = useState<"general" | "model" | "submit">("general");
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsStatus, setSettingsStatus] = useState<SettingsStatus | null>(
    null,
  );
  const [settingsEpoch, setSettingsEpoch] = useState(0);
  useLayoutEffect(() => {
    const node = dock.current;
    const shell = node?.closest<HTMLElement>(".app-shell");
    if (!node || !shell) return;
    const sync = () => shell.style.setProperty("--dock-height", node.offsetHeight + "px");
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    sync();
    return () => observer.disconnect();
  }, [!!state, loading]);
  const current = state?.tasks.find((t) => t.id === selected);
  const draftKey = selected || "project:" + workspace;
  const liveDraftKey = useRef(draftKey);
  useLayoutEffect(() => { liveDraftKey.current = draftKey; }, [draftKey]);
  const restoreDraft = (key: string) => {
    const draft = drafts.current.get(key);
    setPrompt(draft?.prompt || "");
    setIntent(draft?.intent ?? "work");
    setSkill(draft?.skill || "");
    setRepeatOf(draft?.repeatOf || "");
    setSuggestions(null);
  };
  useLayoutEffect(() => {
    if (prompt) drafts.current.set(draftKey, {prompt, skill, repeatOf,intent});
    else drafts.current.delete(draftKey);
  }, [draftKey, prompt, skill, repeatOf,intent]);
  useLayoutEffect(() => {
    const node = threadScroll.current;
    if (!node || !selected) return;
    node.scrollTop = scrollPositions.current.get(selected) ?? node.scrollHeight;
    return () => { scrollPositions.current.set(selected, node.scrollTop); };
  }, [selected, !!nativeDocument, !!current]);
  const returnFocus = useRef<HTMLElement | null>(null);
  const openSearch = () => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSidebarOpen(false);
    setModal("search");
  };
  useLayoutEffect(() => {
    if (modal || !returnFocus.current) return;
    const target = returnFocus.current;
    returnFocus.current = null;
    const frame = requestAnimationFrame(() => {
      if (target.isConnected && target.getClientRects().length) target.focus();
      else input.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [modal]);
  const currentEvents = selected ? events[selected] || [] : [];
  const tools = currentEvents.filter((e) => e.type === "tool");
  const billing = [...(current?.billing || [])];
  for (const event of currentEvents.filter((item) => item.type === "billing")) {
    try {
      const record = JSON.parse(event.text) as BillingRecord;
      if (!billing.some((item) => item.call === record.call)) billing.push(record);
    } catch {
      // Ignore malformed billing events; costs must be provider-reported values.
    }
  }
  const billingSummary = summarizeBilling(billing);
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
      setRefreshFailure(null);
      setWorkspace((old) =>
        next.debugMCP && next.debugMCPWorkspace && next.workspaces.some((w) => w.id === next.debugMCPWorkspace)
          ? next.debugMCPWorkspace
          : old && next.workspaces.some((w) => w.id === old)
          ? old
          : next.workspaces[0]?.id || "",
      );
      return next;
    } catch (e) {
      // A rejected origin cannot be fixed by submitting credentials.
      const status = e instanceof ApiError ? e.status : undefined;
      if (status === 401 || status === 403) {
        setRefreshFailure(status === 403 ? "forbidden" : null);
        setAuthError("");
        setState(null);
      } else {
        setRefreshFailure("offline");
      }
      return null;
    } finally {
      setLoading(false);
    }
  }, []);
  const loadRecentFiles = useCallback(async () => {
    try { setRecentFiles((await standalone.recent()).documents.slice(0, 5)); }
    catch { setRecentFiles([]); }
  }, []);
  useEffect(() => { if (state?.local) void loadRecentFiles(); }, [state?.local, loadRecentFiles]);
  const openNativeFile = async () => {
    if (openingNativeFile) return;
    if (nativeDocument && nativeDirty && !window.confirm(lang === "zh" ? "放弃尚未保存的修改吗？" : "Discard unsaved changes?")) return;
    setOpeningNativeFile(true);
    try {
      const result = await standalone.open();
      if ("cancelled" in result) return;
      setNativeDocument(result);
      setNativeDirty(false);
      void loadRecentFiles();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not open file"); }
    finally { setOpeningNativeFile(false); }
  };
  const openRecentFile = async (recent: RecentDocument) => {
    if (nativeDocument && nativeDirty && !window.confirm(lang === "zh" ? "放弃尚未保存的修改吗？" : "Discard unsaved changes?")) return;
    try {
      setNativeDocument(await standalone.reopen(recent.id));
      setNativeDirty(false);
      void loadRecentFiles();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not reopen file"); }
  };
  const createNativeDraft = () => {
    if (nativeDocument && nativeDirty && !window.confirm(lang === "zh" ? "放弃尚未保存的修改吗？" : "Discard unsaved changes?")) return;
    setNativeDocument({ documentId: "", name: lang === "zh" ? "未命名.md" : "Untitled.md", content: standalone.encodeText(""), mimeType: "text/markdown" });
    setNativeDirty(false);
  };
  const dropLocalFile = async (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault();
    const picked = event.dataTransfer.files[0];
    if (!picked) return;
    if (nativeDocument && nativeDirty && !window.confirm(lang === "zh" ? "放弃尚未保存的修改吗？" : "Discard unsaved changes?")) return;
    if (picked.size > 16 * 1024 * 1024) { setError(lang === "zh" ? "请选择不超过 16 MiB 的文件" : "Choose a file up to 16 MiB"); return; }
    const bytes = new Uint8Array(await picked.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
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
  const io = useNativeTools(!!state?.local && (aiEngaged || !!current || modal === "settings"), !!state?.local && !!running);
  useEffect(() => { io.select({}); }, [selected, workspace, engine, aiEngaged]);
  const [needTab,requireTab]=useState(false);
  useEffect(()=>requireTab(false),[prompt,workspace,selected,intent,io.selection.browser]);
  const targetPicker = <Targets expanded={needTab} io={io} zh={lang === "zh"} disabled={busy}/>;
  useEffect(() => {
    if (!state) return;
    const refresh = () => {
      if (!document.hidden) void loadState(aiEngaged || modal === "settings");
    };
    // A schedule may start while the foreground session is idle.
    const id = window.setInterval(running ? refresh : () => {
      if (!document.hidden) void loadState(false);
    }, running ? 5000 : 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [Boolean(state), running, loadState, aiEngaged, modal]);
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
    if (asking || !workspace) {
      setFiles([]);
      return;
    }
    let active = true;
    setFiles([]);
    api.files(workspace)
      .then(r=>{if(active)setFiles(r.files||[])})
      .catch(e=>{if(active)setError(String(e))});
    return () => {
      active = false;
    };
  }, [asking, workspace, current?.id, current?.status]);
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
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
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
  const [writeFolder,setWriteFolder] = useState("");
  const activeFolder=state?.workspaces.find(w=>w.id===workspace);
  skillLinkRequestContext.current = `${workspace}\u0000${selected || ""}\u0000${current?.id || ""}`;
  useEffect(()=>setWriteFolder(""),[workspace,selected,accessMode,repeatOf]);
  useEffect(() => {
    skillLinkRequestSequence.current++;
    const preview = skillInstallPreview;
    if (preview?.source === "link") void api.cancelSkillPreview(preview.previewId).catch(() => {});
    setSkillInstallInline(false);
    setSkillLinkAwaiting(false);
    setSkillInstallPreview(undefined);
    setSkillInstallError("");
    setSkillInstallNotice("");
  }, [selected, current?.id]);
  const submit = async (withoutTab=false) => {
    if (!prompt.trim() || busy || skillInstallBusy || uploads > 0 || submitting.current) return;
    const trimmedPrompt = prompt.trim();
    const bareLink = /^(?:https?|ftp|file):\/\/\S+[。.!！]?$/i.test(trimmedPrompt);
    const skillLink = explicitSkillInstallLink(prompt) || (skillLinkAwaiting && bareLink ? trimmedPrompt.replace(/[。.!！]+$/, "") : undefined);
    if (skillLink) {
      const requestId = ++skillLinkRequestSequence.current;
      const requestContext = skillLinkRequestContext.current;
      const previousPreview = skillInstallPreview;
      if (previousPreview?.source === "link") {
        try { await api.cancelSkillPreview(previousPreview.previewId); }
        catch {
          setSkillInstallError(lang === "zh" ? "上一个技能审核尚未取消，请重试。" : "The previous Skill review could not be cancelled. Try again.");
          setSkillInstallInline(true);
          return;
        }
      }
      setSkillInstallError("");
      setSkillInstallNotice("");
      setSkillInstallPreview(undefined);
      setSkillInstallSource("link");
      setSkillInstallLinkValue(skillLink);
      setSkillInstallInline(true);
      setSkillLinkAwaiting(false);
      setPrompt("");
      setSkillInstallBusy(true);
      try {
        const result = await api.inspectSkillLink(skillLink);
        if (!result.previewId || !result.name) throw new Error("The GitHub Skill could not be reviewed.");
        if (requestId !== skillLinkRequestSequence.current || requestContext !== skillLinkRequestContext.current) {
          await api.cancelSkillPreview(result.previewId).catch(() => {});
          return;
        }
        setSkillInstallPreview({ name: result.name, sourceName: result.sourceName || result.name,
          description: result.description || "", fileCount: result.fileCount || 0,
          totalBytes: result.totalBytes || 0, previewId: result.previewId, repository: result.repository,
          skillPath: result.skillPath, commit: result.commit, source: "link" });
      } catch {
        if (requestId === skillLinkRequestSequence.current && requestContext === skillLinkRequestContext.current) {
          setSkillInstallError(lang === "zh" ? "无法读取此公开 GitHub 技能。请检查链接，或改为选择本地文件夹。" : "Could not read this public GitHub Skill. Check the link or choose a local folder.");
        }
      } finally {
        if (requestId === skillLinkRequestSequence.current) setSkillInstallBusy(false);
      }
      return;
    }
    if (skillLinkAwaiting) {
      setSkillLinkAwaiting(false);
      setSkillInstallInline(false);
      setSkillInstallNotice("");
    }
    const install = installRequest(prompt);
    if (install === "skill") {
      setSkillInstallError("");
      setSkillInstallNotice("");
      setSkillInstallPreview(undefined);
      setSkillInstallInline(true);
      setSkillLinkAwaiting(true);
      setSkillInstallNotice(lang === "zh" ? "请粘贴技能的 GitHub 链接。" : "Paste the Skill’s GitHub link.");
      setPrompt("");
      return;
    }
    if (install === "liteapp") {
      if (!appsAvailable) {
        setError(appsUnavailableError);
        return;
      }
      if (await openApps()) setPrompt("");
      return;
    }
    if (skillInstallPreview?.source === "link") {
      try { await api.cancelSkillPreview(skillInstallPreview.previewId); }
      catch {
        setSkillInstallError(lang === "zh" ? "技能审核尚未取消，请重试或先取消审核。" : "The Skill review is still active. Retry or cancel it first.");
        return;
      }
      setSkillInstallPreview(undefined);
      setSkillInstallInline(false);
    }
    if (!workspace && !asking) return;
    if (previewDirty) {
      setError(lang === "zh" ? "请先保存或关闭预览中的修改，再发送任务。" : "Save or close your edited preview before sending this task.");
      return;
    }
    const invoke=prompt.trim().match(/^(?:请)?(?:运行|使用|调用)(?:我的)?技能[：:\s]*(.+?)$|^run (?:my )?skill\s+(.+)$/i);
    if(!asking && state?.local && !repeatOf && invoke){
      requestRecipe((invoke[1]||invoke[2]).trim());
      setRecipeSource(undefined);
      setModal("recipes");
      return;
    }
    const webTask=/(?:打开|登录|登陆|访问|浏览|前往|进入|帮我去).{0,18}(?:网站|网页|后台|平台|网店|邮箱|淘宝|京东|Chrome|https?:\/\/)|(?:open|visit|sign in to|log in to)\s+(?:https?:\/\/|chrome\b)|(?:从|去).{0,16}后台.{0,10}(?:下载|导出|查询)/i.test(prompt);
    if(webTask && !withoutTab && !asking && state?.local && !repeatOf && !io.selection.browser){
      requireTab(true);
      setAIEngaged(true);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      if (!state?.ready) {
        const diagnostic = await api.state(true);
        setState(diagnostic);
        if (!diagnostic.ready) {
          await openSettings("submit");
          return;
        }
      }
      const task = await api.createTask({
        intent,
        workspaceWriteback: !asking && state?.local && accessLoaded && accessMode==="ask" && writeFolder===workspace && !repeatOf || undefined,
        nativeTools: !asking && !repeatOf && (io.selection.desktop || io.selection.browser) ? io.selection : undefined,
        workspace,
        engine,
        prompt: prompt.trim(),
        skill: asking ? undefined : skill || undefined,
        parent: current?.workspace === workspace && current.engine === engine && current.status !== "rejected" ? current.id : undefined,
        repeatOf: asking ? undefined : repeatOf || undefined,
      });
      setState(previous => previous && ({
        ...previous, tasks: [task, ...previous.tasks.filter(item => item.id !== task.id)],
      }));
      setWriteFolder("");
      drafts.current.delete(draftKey);
      setPrompt("");
      setSkill("");
      setRepeatOf("");
      setSelected(task.id);
      setEvents((prev) => ({ ...prev, [task.id]: [] }));
      await loadState();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Task could not be started");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const addWorkspace = async (fromSidebar = false) => {
    try {
      const added = await api.addWorkspace();
      if (added?.id) {
        await loadState();
        if (fromSidebar || selected || workspace) {
          if (!leaveDocument()) return;
          restoreDraft("project:" + added.id);
          setActivePanel("workspace");
          setSelected(null);
          setFile("");
          setWorkspaceFile(false);
          setDrawer(false);
        }
        setWorkspace(added.id);
        return added.id;
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "Folder could not be added";
      setError(message);
    }
  };
  const addFile = async (picked?: File) => {
    if (!picked) return;
    if (asking) {
      setError(lang === "zh" ? "添加文件前，请切换到「帮我干活」。" : "Switch to Work before attaching a file.");
      return;
    }
    const previousFailure = lastUploadError.current;
    setError(message => message === previousFailure ? "" : message);
    if (!workspace) {
      lastUploadError.current = lang === "zh" ? "请先选择工作文件夹，再添加附件。" : "Choose a work folder before attaching files.";
      setError(lastUploadError.current);
      return;
    }
    setUploads(n => n + 1);
    try {
      const result = await api.upload(workspace, picked);
      if (liveDraftKey.current !== draftKey) return;
      setPrompt(old => old + (old && !old.endsWith(" ") ? " " : "") + "@" + result.path + " ");
      input.current?.focus();
      setFiles((old) =>
        old.includes(result.path) ? old : [...old, result.path],
      );
    } catch (e) {
      lastUploadError.current = e instanceof Error ? e.message : "File could not be added";
      setError(lastUploadError.current);
    } finally {
      setUploads(n => n - 1);
    }
  };
  const handleType = (value: string) => {
    setPrompt(value);
    const tail = value.slice(value.lastIndexOf("\n") + 1);
    if (asking) { setSuggestions(null); return; }
    if (tail.startsWith("/") && state?.skills.length) setSuggestions("skills");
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
  const connectionMessage = (message: string) => {
    const zh = lang === "zh";
    return /401|403/.test(message)
      ? zh
        ? "凭据无效。请更换 API 密钥。"
        : "Credential invalid. Replace the API key."
      : /402/.test(message)
        ? zh
          ? "余额不足。"
          : "Insufficient credits."
        : /429|HTTP 5/.test(message)
          ? zh
            ? "服务暂时不可用，请稍后重试。"
            : "Temporarily unavailable. Try again later."
          : /connection failed|failed to fetch/i.test(message)
            ? zh
              ? "离线。请检查网络连接。"
              : "Offline. Check your connection."
            : c.checkFailed;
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
    try {
      // The connection check runs against the saved settings, so save first.
      await api.settings({
        ...submittedConfig(providerConfig),
        ...(key ? { key } : {}),
      });
      await api.check();
      setSettingsEpoch((value) => value + 1);
      setSettingsStatus({ tone: "ok", text: c.checkOk });
      const next = await loadState(true);
      syncProviderConfig(next);
    } catch (e) {
      setSettingsStatus({
        tone: "error",
        text: connectionMessage(e instanceof Error ? e.message : ""),
      });
    } finally {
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
  const openSettings = async (entry: "general" | "model" | "submit" = "general") => {
    setSettingsEntry(entry);
    returnFocus.current = entry === "submit" ? input.current :
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setModal("settings");
    setSettingsStatus(null);
    try {
      const next = await loadState(true);
      syncProviderConfig(next);
    } catch {
      /* Keep the local settings shell available. */
    }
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
  // All exits that would unmount an editor use the same discard decision.
  const confirmExit = (includeDocument = false) => {
    if (!previewDirty && !(includeDocument && nativeDirty)) return true;
    return window.confirm(lang === "zh" ? "放弃尚未保存的修改吗？" : "Discard unsaved changes?");
  };
  const closeDrawer = () => {
    if (!confirmExit()) return false;
    setPreviewDirty(false);
    setDrawer(false);
    setDrawerExpanded(false);
    setFile("");
    setWorkspaceFile(false);
    setFileQuery("");
    input.current?.focus();
    return true;
  };
  const returnToFileList = async () => {
    if (!confirmExit()) return false;
    const path = file;
    const fromWorkspace = workspaceFile;
    setPreviewDirty(false);
    setFile("");
    setWorkspaceFile(false);
    setPreviewTask(undefined);
    setActivePanel("workspace");
    setDrawer(true);
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const row = Array.from(document.querySelectorAll<HTMLButtonElement>(debugFileRowSelector))
      .find(button => button.dataset.filePath === path && button.dataset.workspaceFile === String(fromWorkspace));
    const list = document.querySelector<HTMLElement>(debugFileListSelector);
    if (list && row) {
      list.scrollTop = fileListScrollTop.current.atBottom ? list.scrollHeight : fileListScrollTop.current.top;
      fileListScrollTop.current = {top: list.scrollTop, atBottom: list.scrollTop >= Math.max(0, list.scrollHeight - list.clientHeight) - 1};
      row.focus({preventScroll:true});
    }
    return true;
  };
  const showFile = (path: string, staged = false) => {
    const sourceTask = staged ? current?.id : undefined;
    if (file !== path || workspaceFile !== !staged || previewTask !== sourceTask) {
      if (!confirmExit()) return false;
      setPreviewDirty(false);
    }
    const list = document.querySelector<HTMLElement>(debugFileListSelector);
    if (list) fileListScrollTop.current = {top: list.scrollTop, atBottom: list.scrollTop >= Math.max(0, list.scrollHeight - list.clientHeight) - 1};
    setActivePanel("workspace");
    setFile(path);
    setPreviewTask(sourceTask);
    setWorkspaceFile(!staged);
    setDrawer(true);
    setSidebarOpen(false);
    return true;
  };
  const changeWorkspace = (id: string) => {
    if (busy || (workspace !== id && !confirmExit())) return;
    if (workspace !== id && workspace) {
      // A repeated task can target another project without losing the edited prompt or skill.
      if (repeatOf && !selected) {
        keepProjectDraft(id);
        drafts.current.delete(draftKey);
        setSuggestions(null);
      } else {
        restoreDraft("project:" + id);
      }
    }
    setWorkspace(id);
    setActivePanel("workspace");
    if (workspace !== id) {
      setPreviewDirty(false);
      setDrawerExpanded(false);
      setFileQuery("");
      setSelected(null);
      setFile("");
      setWorkspaceFile(false);
      setDrawer(false);
    }
  };
  const leaveDocument = () => {
    if (!confirmExit(true)) return false;
    setPreviewDirty(false);
    setDrawerExpanded(false);
    setFileQuery("");
    setNativeDirty(false);
    setNativeDocument(null);
    return true;
  };
  const createThread = () => {
    if (busy || !leaveDocument()) return;
    setModal(null);
    setProjectOnly(false);
    setActivePanel("workspace");
    setSidebarOpen(false);
    setDrawer(false);
    setDrawerExpanded(false);
    setSelected(null);
    keepProjectDraft(workspace);
    restoreDraft("project:" + workspace);
    setAIEngaged(true);
    setFile("");
    setWorkspaceFile(false);
    setError("");
    setTimeout(() => input.current?.focus(), 50);
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        if (!modal && sidebarOpen) setSidebarOpen(false);
        else if (!modal && drawer && activePanel === "workspace" &&
          event.target instanceof Element && event.target.closest(".artifact-drawer") &&
          !event.target.closest("input, textarea, [contenteditable=true], [role=dialog]")) closeDrawer();
        return;
      }
      if (modal) return;
      if (!event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        createThread();
      } else if (event.key === "/") {
        event.preventDefault();
        openSearch();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [nativeDirty, previewDirty, lang, workspace, busy, modal, sidebarOpen, drawer, activePanel]);
  const activateTask = (task: Task) => {
    if (busy || !leaveDocument()) return false;
    restoreDraft(task.id);
    setIntent(drafts.current.get(task.id)?.intent ?? (task.intent==="ask" || task.chatOnly ? "ask" : "work"));
    setActivePanel("workspace");
    setSelected(task.id);
    if (workspace !== task.workspace) setProjectOnly(false);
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
    setDrawerExpanded(false);
    setSidebarOpen(false);
    return true;
  };
  const tasks = state?.tasks || [];
  const visibleTasks = useMemo(() => {
    const pins = new Set(pinned);
    return tasks.filter(t => !projectOnly || t.workspace === workspace)
      .sort((a,b) => Number(pins.has(b.id)) - Number(pins.has(a.id)));
  }, [tasks, pinned, workspace, projectOnly]);
  const query = fileQuery.trim().toLowerCase();
  const drawerFiles = files.filter(path => path.toLowerCase().includes(query));
  const drawerChanges = current?.changes.filter(change => change.path.toLowerCase().includes(query)) ?? [];

  const [debugMcpDialog,setDebugMcpDialog] = useState<string|null>(null);
  const [debugMcpError,setDebugMcpError] = useState("");
  const [debugWindowState,setDebugWindowState] = useState<"unknown"|"normal"|"maximized">("unknown");
  const [debugZoom,setDebugZoom] = useState(100);
  const [debugFocusEpoch,setDebugFocusEpoch] = useState(0);
  const debugNavigationStack = useRef<Array<{activePanel:MainPanel;selected:string|null;drawer:boolean;file:string;workspaceFile:boolean;modal:Modal;settingsEntry:"general"|"model"|"submit"}>>([]);
  const debugStateRef = useRef<Record<string, unknown>>({});
  void debugFocusEpoch;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const focusRegion = focused?.closest("[role=dialog]") ? "dialog" : focused?.closest(".sidebar") ? "sidebar" : focused?.closest("main") ? "main" : "other";
  const selectedCell = document.querySelector<HTMLInputElement>('.office-workbook td.selected input[data-testid^="office-cell-"]');
  const selectedCellElement = selectedCell?.closest<HTMLElement>('td');
  const activeCellAddress = selectedCell?.dataset.testid?.slice('office-cell-'.length) || '';
  const selectionInViewport = isElementFullyVisible(selectedCellElement);
  debugStateRef.current = {
    page: document.querySelector('dialog.delivery-list[open]') ? "dialog:deliveries" : modal ? `dialog:${modal}` : nativeDocument ? "native-document" : file ? "file-preview" : activePanel,
    activePanel,
    section: modal === "settings" ? settingsEntry : "",
    settingsArea: modal === "settings" ? document.querySelector<HTMLButtonElement>('.modal-card[role="dialog"][data-debug-dialog="settings"] .settings-layout nav button[aria-current="location"]')?.dataset.settingsArea || "" : "",
    selectionPresent: !!activeCellAddress || !!selected,
    selectionKind: activeCellAddress ? "spreadsheet-cell" : selected ? "task" : "none",
    selectionInViewport,
    activeCellAddress,
    documentOpen: !!file || !!nativeDocument,
    documentKind: file ? file.split(".").pop()?.toLowerCase() || "unknown" : nativeDocument ? nativeDocument.name.split(".").pop()?.toLowerCase() || "native" : "none",
    activeDocumentParagraph: 0,
    suggestionOpen: false,
    suggestionPending: false,
    suggestionRequestAvailable: false,
    scrollRegion: "none",
    scrollAtTop: true,
    scrollAtBottom: true,
    refreshFailed: !!refreshFailure,
    loopbackAITest: Boolean(state?.loopbackAITest),
    intentMode: document.querySelector<HTMLElement>('[data-testid="intent-ask"]')?.getAttribute("aria-pressed") === "true" ? "ask" : "work",
    askModePressed: document.querySelector<HTMLElement>('[data-testid="intent-ask"]')?.getAttribute("aria-pressed") === "true",
    draftPresent: prompt.length > 0,
    draftLength: prompt.length,
    settingsPanel: modal === "settings" ? (() => {
      if (settingsEntry === "model") return "model";
      const dialog = document.querySelector<HTMLElement>('.modal-card[role="dialog"][data-debug-dialog="settings"]');
      const pane = dialog?.querySelector<HTMLElement>(".settings-pane");
      if (!pane) return "general";
      const activeArea = dialog?.querySelector<HTMLElement>('.settings-layout nav button[aria-current="location"]')?.dataset.settingsArea || "general";
      return activeArea;
    })() : "",
    settingsTarget: modal === "settings" ? (() => {
      const dialog = document.querySelector<HTMLElement>('.modal-card[role="dialog"][data-debug-dialog="settings"]');
      const pane = dialog?.querySelector<HTMLElement>(".settings-pane");
      if (!pane) return "none";
      const activeArea = dialog?.querySelector<HTMLElement>('.settings-layout nav button[aria-current="location"]')?.dataset.settingsArea;
      if (activeArea !== "agent") return "none";
      const bounds = pane.getBoundingClientRect();
      const visible = (selector: string) => {
        const item = pane.querySelector<HTMLElement>(selector);
        if (!item) return Number.POSITIVE_INFINITY;
        const rect = item.getBoundingClientRect();
        return rect.bottom <= bounds.top || rect.top >= bounds.bottom ? Number.POSITIVE_INFINITY : 0;
      };
      const toolsVisible = Number.isFinite(visible(".settings-tools"));
      const permissionsVisible = Number.isFinite(visible(".access-mode-group"));
      return toolsVisible && permissionsVisible ? "both" : toolsVisible ? "tools" : permissionsVisible ? "permissions" : "none";
    })() : "",
    providerReady: Boolean(state?.settings?.ready ?? state?.ready),
		selectedModelLabel: state?.loopbackAITest
		  ? (document.querySelector<HTMLButtonElement>('[data-testid="model-link"]')?.title || document.querySelector<HTMLButtonElement>('[data-testid="model-link"]')?.textContent?.trim() || "")
		  : undefined,
		skillInstallPreviewPresent: Boolean(skillInstallPreview),
		skillInstallInline,
		skillLinkAwaiting,
		skillInstallPreviewDetails: skillInstallPreview ? {name:skillInstallPreview.name,sourceName:skillInstallPreview.sourceName,fileCount:skillInstallPreview.fileCount,totalBytes:skillInstallPreview.totalBytes,repository:skillInstallPreview.repository,skillPath:skillInstallPreview.skillPath,commit:skillInstallPreview.commit,source:skillInstallPreview.source} : null,
		skillInstallNoticePresent: Boolean(skillInstallNotice),
		appsManagerLaunchState,
    taskRunning: Boolean(current && !isTerminal(current.status)),
    taskStopping: Boolean(document.querySelector(".stop-button:disabled")),
    accessMode: ["ask", "auto", "full"].includes(accessMode) ? accessMode : "unknown",
    drawerOpen: drawer,
    fileListCount: document.querySelectorAll(debugFileRowSelector).length,
    searchActive: !!fileQuery.trim(),
    searchResultCount: drawerFiles.length,
    availableActions: ["navigate", "back", "screen_state", "screenshot", "list_files", "search", "edit_cell", "cancel", "discard", "resolve_discard", "save_copy", "reopen", "set_zoom", "set_window_state", "open_suggestion", "cancel_suggestion", "scroll_to", "set_draft", "clear_draft", "set_panel", "preview_skill_fixture", "cancel_skill_fixture", "confirm_skill_fixture", "open_apps_manager", ...(state?.debugMCP ? ["preview_public_skill_link_sample", "submit_public_skill_link_chat_sample", "confirm_public_skill_link_chat_sample", "cancel_public_skill_link_sample"] : [])],
    dialog: debugMcpDialog || (document.querySelector('dialog.delivery-list[open]') ? "deliveries" :
      document.querySelector<HTMLElement>('[role="dialog"][data-debug-dialog]')?.dataset.debugDialog || modal || null),
    dialogOpen: !!debugMcpDialog || !!document.querySelector('[role="dialog"]') || !!document.querySelector('dialog.delivery-list[open]'),
    dirty: previewDirty || nativeDirty,
    busy,
    error: error || authError || debugMcpError,
    focus: {region: focusRegion, kind: focused?.tagName.toLowerCase() || "none", testId: ["open-documents","open-settings","nav-search","nav-brain","nav-skills","nav-schedules","new-task","workspace-file-row","office-text-run","suggest-open","suggest-instruction","suggest-cancel","model-link","access-link","manage-skills"].includes(focused?.dataset.testid || "") ? focused?.dataset.testid : ""},
    zoomPercent: debugZoom,
    windowState: debugWindowState,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  };
  const handledDebugCommands = useRef(new Set<string>());
  const captureWaiters = useRef(new Map<string, {resolve:(value:string)=>void;reject:(reason:Error)=>void}>());
  useEffect(() => {
    const receive = (event: Event) => {
      const value = (event as CustomEvent<string>).detail;
      if (typeof value !== "string" || !value.startsWith("lc:mcp-frame:")) return;
      const split = value.indexOf(":", "lc:mcp-frame:".length);
      if (split < 0) return;
      const id = value.slice("lc:mcp-frame:".length, split);
      const data = value.slice(split + 1);
      const waiter = captureWaiters.current.get(id);
      if (!waiter) return;
      captureWaiters.current.delete(id);
      if (!data.startsWith("data:image/png;base64,")) waiter.reject(new Error("host returned an invalid PNG frame"));
      else waiter.resolve(data.slice("data:image/png;base64,".length));
    };
    window.addEventListener("lile-host-message", receive);
    return () => window.removeEventListener("lile-host-message", receive);
  }, []);
  useEffect(() => {
    const focusChanged = () => setDebugFocusEpoch(value => value + 1);
    const hostMessage = (event: Event) => {
      const value = (event as CustomEvent<string>).detail;
      if (value === "lc:normal" || value === "lc:maximized") setDebugWindowState(value === "lc:maximized" ? "maximized" : "normal");
      if (typeof value === "string" && value.startsWith("lc:zoom:")) {
        const percent = Number(value.slice("lc:zoom:".length));
        if (Number.isInteger(percent) && percent >= 50 && percent <= 200) setDebugZoom(percent);
      }
    };
    document.addEventListener("focusin", focusChanged);
    window.addEventListener("lile-host-message", hostMessage);
    return () => { document.removeEventListener("focusin", focusChanged); window.removeEventListener("lile-host-message", hostMessage); };
  }, []);
  useEffect(() => {
    const controlWorkspace = state?.debugMCPWorkspace;
    if (!state?.debugMCP || !controlWorkspace || !state.local || workspace !== controlWorkspace) return;
    let cancelled = false;
    let timer = 0;
    const statePayload = () => {
      const cell = document.querySelector<HTMLInputElement>('.office-workbook td.selected input[data-testid^="office-cell-"]');
      const visible = isElementFullyVisible(cell?.closest<HTMLElement>('td'));
      const address = cell?.dataset.testid?.slice('office-cell-'.length) || "";
      const state = debugStateRef.current;
      const deliveriesOpen = !!document.querySelector('dialog.delivery-list[open]');
      const docxEditor = document.querySelector<HTMLElement>('.office-editor[data-office-kind="docx"]');
      const fileList = document.querySelector<HTMLElement>(debugFileListSelector);
      const textRuns = docxEditor ? Array.from(docxEditor.querySelectorAll<HTMLTextAreaElement>('textarea[data-testid="office-text-run"]')) : [];
      const focusedRun = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>(".office-text-run") : null;
      const activeParagraph = focusedRun ? textRuns.findIndex(run => run.closest(".office-text-run") === focusedRun) + 1 : 0;
      const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const focusRegion = focused?.closest("[role=dialog]") ? "dialog" : focused?.closest(".sidebar") ? "sidebar" : focused?.closest("main") ? "main" : "other";
      const focusTestId = ["open-documents","open-settings","nav-search","nav-brain","nav-skills","nav-schedules","nav-deliveries","new-task","workspace-file-row","office-text-run","suggest-open","suggest-instruction","suggest-cancel"].includes(focused?.dataset.testid || "") ? focused?.dataset.testid : "";
      const fileListCount = document.querySelectorAll(debugFileRowSelector).length;
      const suggestion = docxEditor?.querySelector<HTMLElement>('.selection-assist[data-suggest-open="true"]');
      // SettingsLayout owns its active tab state. Its scroll updates do not
      // rerender App, so the render-time snapshot above can lag behind the
      // actual settings pane. Read the visible section directly for each MCP
      // state response and acknowledgement.
      const settingsDialog = document.querySelector<HTMLElement>('.modal-card[role="dialog"][data-debug-dialog="settings"]');
      const activeDebugDialog = document.querySelector<HTMLElement>('[role="dialog"][data-debug-dialog]')?.dataset.debugDialog || null;
      const settingsPane = settingsDialog?.querySelector<HTMLElement>(".settings-pane");
      const settingsBounds = settingsPane?.getBoundingClientRect();
      const activeSectionButton = settingsDialog?.querySelector<HTMLButtonElement>('.settings-layout nav button[aria-current="location"]');
      const visibleSettingsArea = activeSectionButton?.dataset.settingsArea || (settingsPane && settingsBounds
        ? Array.from(settingsPane.querySelectorAll<HTMLElement>("[data-section]")).filter(section => section.getBoundingClientRect().top <= settingsBounds.top + 32).at(-1)?.dataset.section || "general"
        : "");
      const visibleSettingsTarget = (() => {
        if (!settingsPane || !settingsBounds || visibleSettingsArea !== "agent") return "none";
        const intersects = (selector: string) => {
          const item = settingsPane.querySelector<HTMLElement>(selector);
          if (!item) return false;
          const rect = item.getBoundingClientRect();
          return rect.bottom > settingsBounds.top && rect.top < settingsBounds.bottom;
        };
        const tools = intersects(".settings-tools");
        const permissions = intersects(".access-mode-group");
        return tools && permissions ? "both" : tools ? "tools" : permissions ? "permissions" : "none";
      })();
      // Native <dialog> open/close changes can precede React's next render.
      // Re-read this state at acknowledgement time so a fast navigation/back
      // pair cannot return the previous render's dialog status.
      const dialog = deliveriesOpen ? "deliveries" : activeDebugDialog;
      const priorPage = typeof state.page === "string" ? state.page : "workspace";
      const page = deliveriesOpen ? "dialog:deliveries" : activeDebugDialog ? `dialog:${activeDebugDialog}` : priorPage.startsWith("dialog:") ? (state.activePanel || "workspace") : priorPage;
      const scrollRegion = docxEditor ? "docx-editor" : fileList ? "file-list" : "none";
      const scrollTop = docxEditor ? docxEditor.scrollTop : fileList?.scrollTop || 0;
      const scrollHeight = docxEditor ? docxEditor.scrollHeight : fileList?.scrollHeight || 0;
      const clientHeight = docxEditor ? docxEditor.clientHeight : fileList?.clientHeight || 0;
      const askModeButton = document.querySelector<HTMLElement>('[data-testid="intent-ask"]');
      const askModePressed = askModeButton?.getAttribute("aria-pressed") === "true";
      const availableActions = state.loopbackAITest === true && Array.isArray(state.availableActions)
        ? [...state.availableActions, "set_ask_mode", "submit_ask", "stop_ask"]
        : state.availableActions;
      return {...state, page, dialog, dialogOpen: deliveriesOpen || !!activeDebugDialog, settingsArea: settingsDialog ? visibleSettingsArea : "", settingsPanel: settingsDialog ? (state.section === "model" ? "model" : state.section === "submit" ? "submit" : visibleSettingsArea || "general") : "", settingsTarget: settingsDialog ? visibleSettingsTarget : "", savedDraftCount: document.querySelectorAll('[data-testid="saved-project-draft"]').length, intentMode: askModeButton ? (askModePressed ? "ask" : "work") : "unknown", askModePressed, availableActions, focus: {region:focusRegion,kind:focused?.tagName.toLowerCase()||"none",testId:focusTestId}, fileListCount, fileListScrollTop: fileList?.scrollTop || 0, activeCellAddress: address, selectionPresent: !!address || !!state.selectionPresent, selectionKind: address ? "spreadsheet-cell" : state.selectionKind, selectionInViewport: visible, activeDocumentParagraph: activeParagraph, suggestionOpen: !!suggestion, suggestionPending: suggestion?.dataset.suggestPending === "true", suggestionRequestAvailable: !!suggestion?.querySelector('[data-testid="suggest-send"]'), scrollRegion, scrollAtTop: scrollTop <= 1, scrollAtBottom: scrollTop >= Math.max(0, scrollHeight - clientHeight) - 1, workspace: controlWorkspace};
    };
    const syncState = async () => {
      try { await api.debugMcpState(controlWorkspace, statePayload()); } catch { /* Opt-in endpoint remains unavailable outside the enabled host. */ }
    };
    const capture = (id: string) => new Promise<string>((resolve,reject) => {
      const bridge = getHost();
      if (!bridge) { reject(new Error("native WebView2 host is unavailable")); return; }
      const timeout = window.setTimeout(() => { captureWaiters.current.delete(id); reject(new Error("native screenshot timed out")); }, 10000);
      captureWaiters.current.set(id,{resolve:value=>{window.clearTimeout(timeout);resolve(value)},reject:error=>{window.clearTimeout(timeout);reject(error)}});
      bridge.postMessage(`lc:mcp-capture:${id}`);
    });
    const runEditorOperation = (operation: Omit<DevMcpOperation,"id">) => new Promise<{ok:boolean;error?:string;path?:string;dialog?:string|null}>((resolve,reject) => {
      const id = `dev-mcp-${crypto.randomUUID()}`;
      const controller = new AbortController();
      const timeout = window.setTimeout(() => { controller.abort(); window.removeEventListener("lile-dev-mcp-result",receive); reject(new Error("app editor operation timed out after 70 seconds")); },MCP_EDITOR_OPERATION_TIMEOUT_MS);
      const receive = (event: Event) => {
        const result = (event as CustomEvent<{id:string;ok:boolean;error?:string;path?:string;dialog?:string|null}>).detail;
        if (result?.id !== id) return;
        window.clearTimeout(timeout); window.removeEventListener("lile-dev-mcp-result",receive);
        resolve(result);
      };
      window.addEventListener("lile-dev-mcp-result",receive);
      window.dispatchEvent(new CustomEvent<DevMcpOperation>("lile-dev-mcp-operation",{detail:{...operation,id,signal:controller.signal}}));
    });
    const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const waitForDebugDialog = (name: string | null) => new Promise<void>((resolve, reject) => {
      const started = performance.now();
      const check = () => {
        const active = document.querySelector<HTMLElement>('[role="dialog"][data-debug-dialog]')?.dataset.debugDialog || null;
        if (active === name) resolve();
        else if (performance.now() - started > 3000) reject(new Error(name ? `the ${name} dialog did not reach the requested state` : "the dialog did not close through its normal control"));
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
    const waitForMcpReady = (selector: string, label: string) => new Promise<void>((resolve,reject) => {
      const began = performance.now();
      const check = () => {
        if (document.querySelector(selector)) resolve();
        else if (performance.now() - began > 10000) reject(new Error(`${label} did not register its development MCP listener`));
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
    const waitForMcpGone = (selector: string, label: string) => new Promise<void>((resolve,reject) => {
      const began = performance.now();
      const check = () => {
        if (!document.querySelector(selector)) resolve();
        else if (performance.now() - began > 10000) reject(new Error(`${label} did not close through its normal control`));
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
    const hostBridge = getHost();
    const process = async (command: {id:string;action:string;path?:string;args?:Record<string,string>}) => {
      if (handledDebugCommands.current.has(command.id)) return;
      handledDebugCommands.current.add(command.id);
      try {
        if (command.action === "navigate_page") {
          const destination = command.args?.destination as DebugRoute;
          if (!("home files search settings skills schedules brain deliveries".split(" ").includes(destination))) throw new Error("destination is outside the app navigation allowlist");
          const section = command.args?.section || "general";
          if (command.args?.section && (destination !== "settings" || !["general","model","submit"].includes(section))) throw new Error("settings section is outside the allowlist");
          if (modal && !(modal === "settings" && ["skills","brain","settings"].includes(destination))) throw new Error("close the current dialog before navigating");
          const preservesUnderlyingPage = new Set<DebugRoute>(["settings","skills","search","schedules","deliveries"]).has(destination);
          debugNavigationStack.current.push({activePanel,selected,drawer,file,workspaceFile,modal,settingsEntry});
          if (file && destination !== "files" && !preservesUnderlyingPage && previewDirty) { debugNavigationStack.current.pop(); throw new Error("unsaved workbook changes; use discard to review the confirmation before navigating"); }
          if (file && destination !== "files" && !preservesUnderlyingPage && !closeDrawer()) { debugNavigationStack.current.pop(); throw new Error("navigation was cancelled by the current unsaved changes dialog"); }
          if (destination === "settings") {
            if (modal === "settings") {
              setSettingsEntry((command.args?.section || "general") as "general"|"model"|"submit");
            } else {
              returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
              await openSettings((command.args?.section || "general") as "general"|"model"|"submit");
            }
          } else if (modal === "settings" && destination === "skills") {
            const openSkills = document.querySelector<HTMLButtonElement>('[data-testid="manage-skills"]');
            if (!openSkills || openSkills.disabled) throw new Error("the normal Manage skills control is unavailable");
            openSkills.scrollIntoView({block:"nearest"});
            await settle();
            openSkills.click();
            await waitForDebugDialog("skills");
          } else if (modal === "settings" && destination === "brain") {
            (document.querySelector<HTMLButtonElement>('[data-testid="manage-memory"]'))?.click();
          } else {
            const nav = {home:"new-task",files:"open-documents",search:"nav-search",skills:"nav-skills",schedules:"nav-schedules",brain:"nav-brain",deliveries:"nav-deliveries"}[destination];
            const button = nav ? document.querySelector<HTMLButtonElement>(`button[data-testid="${nav}"]`) : null;
            if (!button || button.disabled) throw new Error("the requested app navigation entry is unavailable");
            button.click();
            if (destination === "deliveries") {
              await new Promise<void>((resolve, reject) => {
                const started = performance.now();
                const check = () => {
                  if (document.querySelector('dialog.delivery-list[open]')) resolve();
                  else if (performance.now() - started > 3000) reject(new Error("Deliveries navigation did not open its dialog"));
                  else requestAnimationFrame(check);
                };
                requestAnimationFrame(check);
              });
            }
          }
          await settle();
        } else if (command.action === "preview_skill_fixture") {
          if (!state?.debugMCP || modal !== "skills") throw new Error("open the Skills manager in the isolated development profile first");
          if (skillInstallBusy || skillInstallPreview) throw new Error("finish or cancel the current Skill review first");
          setSkillInstallBusy(true);
          setSkillInstallError("");
          setSkillInstallNotice("");
          try {
            const result = await api.debugMcpSkillFixturePreview(controlWorkspace);
            setSkillInstallPreview({
              name: result.name, sourceName: result.sourceName, description: result.description,
              fileCount: result.fileCount, totalBytes: result.totalBytes, previewId: result.previewId, fixture: true,
            });
          } finally {
            setSkillInstallBusy(false);
          }
          await waitForMcpReady('[data-testid="confirm-install-skill"]', "fixed Skill review");
        } else if (command.action === "cancel_skill_fixture") {
          if (!skillInstallPreview?.fixture) throw new Error("the fixed Skill review is not open");
          const button = document.querySelector<HTMLButtonElement>('[data-testid="cancel-install-skill"]');
          if (!button || button.disabled) throw new Error("the normal Skill review Cancel control is unavailable");
          button.click();
          await waitForMcpReady('[data-debug-skill-preview="closed"]', "cancelled Skill review");
        } else if (command.action === "confirm_skill_fixture") {
          if (!skillInstallPreview?.fixture) throw new Error("the fixed Skill review is not open");
          const button = document.querySelector<HTMLButtonElement>('[data-testid="confirm-install-skill"]');
          if (!button || button.disabled) throw new Error("the normal Skill review confirmation is unavailable");
          button.click();
          await waitForMcpReady('[data-testid="skill-install-notice"]', "Skill install result");
        } else if (command.action === "preview_public_skill_link_sample") {
          if (!state?.debugMCP || (modal !== "skills" && modal !== "recipes")) throw new Error("the fixed public Skill link sample is available only in an explicitly isolated development profile");
          if (skillInstallBusy || skillInstallPreview) throw new Error("finish or cancel the current Skill review first");
          if (modal === "recipes") {
            const entry = document.querySelector<HTMLButtonElement>('[data-testid="install-skill-from-my-skills"]');
            if (!entry || entry.disabled) throw new Error("the normal My skills Install skill control is unavailable");
            entry.click();
            await waitForDebugDialog("skills");
          }
          setSkillInstallSource("link");
          setSkillInstallLinkValue("https://github.com/nicoloboschi/my-skills/tree/7ccb98a9db752e3dfad7656f734cfcc4a4b43248/skills/nocrap");
          await settle();
          const linkInput = document.querySelector<HTMLInputElement>('[data-testid="skill-install-link"]');
          const previewButton = document.querySelector<HTMLButtonElement>('[data-testid="preview-skill-link"]');
          if (!linkInput || !previewButton || previewButton.disabled) throw new Error("the normal public Skill link preview controls are unavailable");
          linkInput.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          setter?.call(linkInput, "https://github.com/nicoloboschi/my-skills/tree/7ccb98a9db752e3dfad7656f734cfcc4a4b43248/skills/nocrap");
          linkInput.dispatchEvent(new Event("input", { bubbles: true }));
          linkInput.dispatchEvent(new Event("change", { bubbles: true }));
          await settle();
          const readyPreviewButton = document.querySelector<HTMLButtonElement>('[data-testid="preview-skill-link"]');
          if (!readyPreviewButton || readyPreviewButton.disabled) throw new Error("the public Skill link preview control is not ready");
          readyPreviewButton.click();
          await waitForMcpReady('[data-debug-skill-preview="open"]', "public GitHub Skill review");
        } else if (command.action === "cancel_public_skill_link_sample") {
          if (!state?.debugMCP) throw new Error("the fixed public Skill review is available only in an isolated development profile");
          const button = document.querySelector<HTMLButtonElement>('[data-testid="chat-cancel-skill-install"], [data-testid="cancel-skill-link-wait"], [data-testid="cancel-install-skill"]');
          if (!button || button.disabled) throw new Error("the normal Skill review Cancel control is unavailable");
          button.click();
          if (button.dataset.testid === "cancel-skill-link-wait" || button.dataset.testid === "chat-cancel-skill-install") {
            await waitForMcpGone('[data-testid="chat-skill-install"]', "cancelled public Skill chat review");
          } else {
            await waitForMcpReady('[data-debug-skill-preview="closed"]', "cancelled public Skill review");
          }
        } else if (command.action === "submit_public_skill_link_chat_sample") {
          if (!state?.debugMCP || modal || skillInstallBusy) throw new Error("the fixed chat sample is available only with the isolated composer ready");
          const phase = command.args?.choice;
          if (phase !== "request" && phase !== "url" && phase !== "direct") throw new Error("choose one fixed chat sample phase");
          if (phase === "url" && !document.querySelector('[data-testid="cancel-skill-link-wait"]')) throw new Error("the composer is not waiting for a Skill link");
          if (phase !== "request" && document.querySelector('[data-testid="chat-confirm-skill-install"]')) throw new Error("cancel the existing public Skill review first");
          const textarea = input.current;
          const setter = textarea && Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
          if (!textarea || !setter || textarea.readOnly) throw new Error("the normal task composer is unavailable");
          const sampleURL = "https://github.com/nicoloboschi/my-skills/tree/7ccb98a9db752e3dfad7656f734cfcc4a4b43248/skills/nocrap";
          const sampleText = phase === "request" ? "帮我安装这一个技能"
            : phase === "url" ? sampleURL
              : `帮我安装这一个技能 ${sampleURL}`;
          textarea.focus({preventScroll:true});
          setter.call(textarea, sampleText);
          textarea.dispatchEvent(new Event("input", {bubbles:true}));
          await settle();
          const send = document.querySelector<HTMLButtonElement>(".composer-right .send-button:not(.stop-button)");
          if (!send || send.disabled) throw new Error("the normal composer Send control is unavailable");
          send.click();
          await waitForMcpReady(phase === "request" ? '[data-testid="cancel-skill-link-wait"]' : '[data-testid="chat-confirm-skill-install"]',
            phase === "request" ? "waiting for a public Skill link" : "public Skill chat review");
        } else if (command.action === "confirm_public_skill_link_chat_sample") {
          if (!state?.debugMCP || !document.querySelector('[data-testid="chat-confirm-skill-install"]')) throw new Error("the fixed inline Skill review is not open");
          const button = document.querySelector<HTMLButtonElement>('[data-testid="chat-confirm-skill-install"]');
          if (!button || button.disabled) throw new Error("the inline Skill confirmation is unavailable");
          button.click();
          await waitForMcpReady('[data-testid="chat-skill-install"] [role="status"]', "confirmed public Skill install result");
        } else if (command.action === "open_apps_manager") {
          const button = document.querySelector<HTMLButtonElement>('[data-testid="apps-action"]');
          if (!button || button.disabled) throw new Error("the normal Manage apps control is unavailable");
          button.click();
          const attempt = appsOpenAttempt.current;
          if (!attempt || !(await attempt)) throw new Error("Lite App Manager did not report a successful native launch");
          await settle();
        } else if (command.action === "set_zoom") {
          const percent = Number(command.args?.percent);
          if (!Number.isInteger(percent) || percent < 50 || percent > 200 || !hostBridge) throw new Error("native WebView zoom is unavailable or outside 50–200 percent");
          await new Promise<void>((resolve,reject) => {
            const expected = `lc:zoom:${percent}`;
            const timeout = window.setTimeout(() => { window.removeEventListener("lile-host-message",receive); reject(new Error("native host did not confirm zoom")); },3000);
            const receive = (event: Event) => { if ((event as CustomEvent<string>).detail !== expected) return; window.clearTimeout(timeout); window.removeEventListener("lile-host-message",receive); resolve(); };
            window.addEventListener("lile-host-message",receive); hostBridge.postMessage(`lc:mcp-zoom:${percent}`);
          });
        } else if (command.action === "set_window_state") {
          const requested = command.args?.state;
          if ((requested !== "normal" && requested !== "maximized") || !hostBridge) throw new Error("native window state is unavailable or outside the allowlist");
          await new Promise<void>((resolve,reject) => {
            const expected = requested === "maximized" ? "lc:maximized" : "lc:normal";
            const timeout = window.setTimeout(() => { window.removeEventListener("lile-host-message",receive); reject(new Error("native host did not confirm window state")); },3000);
            const receive = (event: Event) => { if ((event as CustomEvent<string>).detail !== expected) return; window.clearTimeout(timeout); window.removeEventListener("lile-host-message",receive); resolve(); };
            window.addEventListener("lile-host-message",receive); hostBridge.postMessage(`lc:mcp-window:${requested}`);
          });
        } else if (command.action === "open_suggestion") {
          const paragraph = Number(command.args?.paragraph);
          if (!Number.isInteger(paragraph) || paragraph < 1 || paragraph > 10000) throw new Error("paragraph must be an integer from 1 to 10000");
          const suggestionPath = file && workspaceFile ? file : "";
          const suggestionName = file;
          if (!suggestionPath || !suggestionName?.toLowerCase().endsWith(".docx")) throw new Error("open a DOCX from the authorized workspace first");
          const listed = await api.files(controlWorkspace);
          if (!listed.files.includes(suggestionPath)) throw new Error("the current DOCX is outside the enabled workspace");
          const editor = document.querySelector<HTMLElement>('[data-testid="document-editor"]');
          if (!editor) throw new Error("open the DOCX preview before requesting its suggestion panel");
          const editButton = editor.querySelector<HTMLButtonElement>('[data-testid="edit-document"]');
          if (editButton) {
            editButton.click();
            await new Promise<void>((resolve,reject) => {
              const started = performance.now();
              const check = () => {
                const activeEditor = document.querySelector<HTMLElement>('[data-testid="document-editor"]');
                if (activeEditor?.querySelector('[data-testid="discard-edit"]')) resolve();
                else if (performance.now() - started > 5000) reject(new Error("DOCX edit mode did not become ready"));
                else requestAnimationFrame(check);
              };
              requestAnimationFrame(check);
            });
          }
          await new Promise<void>((resolve,reject) => {
            const started = performance.now();
            const check = () => {
              const activeOffice = document.querySelector<HTMLElement>('.office-editor[data-office-kind="docx"]');
              if (activeOffice?.querySelector('[data-testid="office-text-run"]') || activeOffice?.querySelector('.office-editor-empty')) resolve();
              else if (activeOffice?.querySelector('[role="alert"]')) reject(new Error("DOCX text content is unavailable"));
              else if (performance.now() - started > 10000) reject(new Error("DOCX text runs did not become ready"));
              else requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          });
          const activeOffice = document.querySelector<HTMLElement>('.office-editor[data-office-kind="docx"]');
          const runs = activeOffice ? Array.from(activeOffice.querySelectorAll<HTMLTextAreaElement>('textarea[data-testid="office-text-run"]')) : [];
          const target = runs[paragraph - 1];
          if (!target) throw new Error("DOCX paragraph index is outside the available text runs");
          if (target.readOnly) throw new Error("the selected DOCX paragraph is read-only");
          target.scrollIntoView({block:"nearest",inline:"nearest"});
          target.focus();
          target.click();
          await settle();
          const opener = await new Promise<HTMLButtonElement>((resolve,reject) => {
            const started = performance.now();
            const check = () => {
              const button = target.closest<HTMLElement>(".office-text-run")?.querySelector<HTMLButtonElement>('[data-testid="suggest-open"]');
              if (button) resolve(button);
              else if (performance.now() - started > 3000) reject(new Error(`DOCX suggestion control did not become available for this paragraph (debug=${Boolean(state?.debugMCP)}, readOnly=${target.readOnly}, focused=${document.activeElement === target}, runConnected=${target.isConnected}, valueLength=${target.value.length})`));
              else requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          });
          opener.click();
          await new Promise<void>((resolve,reject) => {
            const started = performance.now();
            const check = () => {
              if (activeOffice?.querySelector('.selection-assist[data-suggest-open="true"] [data-testid="suggest-instruction"]')) resolve();
              else if (performance.now() - started > 3000) reject(new Error("DOCX suggestion panel did not open"));
              else requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          });
        } else if (command.action === "cancel_suggestion") {
          const office = document.querySelector<HTMLElement>('.office-editor[data-office-kind="docx"]');
          const cancel = office?.querySelector<HTMLButtonElement>('.selection-assist[data-suggest-open="true"] [data-testid="suggest-cancel"]');
          if (!cancel) throw new Error("no DOCX suggestion panel is open");
          const returnTarget = cancel.closest<HTMLElement>(".office-text-run")?.querySelector<HTMLTextAreaElement>('textarea[data-testid="office-text-run"]');
          if (!returnTarget) throw new Error("the DOCX paragraph focus target is unavailable");
          cancel.click();
          await new Promise<void>((resolve,reject) => {
            const started = performance.now();
            const check = () => {
              if (!office?.querySelector('[data-testid="suggest-cancel"]') && document.activeElement === returnTarget) resolve();
              else if (performance.now() - started > 3000) reject(new Error("suggestion cancel did not close and restore paragraph focus"));
              else requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          });
        } else if (command.action === "scroll_to") {
          const targetName = command.args?.target;
          const office = document.querySelector<HTMLElement>('.office-editor[data-office-kind="docx"]');
          if (targetName === "file-list-top" || targetName === "file-list-middle" || targetName === "file-list-bottom") {
            const list = document.querySelector<HTMLElement>(debugFileListSelector);
            if (!list) throw new Error("workspace file list is not open");
            const top = targetName === "file-list-top" ? 0 : targetName === "file-list-middle" ? (list.scrollHeight - list.clientHeight) / 2 : list.scrollHeight;
            list.scrollTo({top,behavior:"instant"});
            fileListScrollTop.current = {top: list.scrollTop, atBottom: list.scrollTop >= Math.max(0, list.scrollHeight - list.clientHeight) - 1};
          } else if (targetName === "document-top") {
            if (!office) throw new Error("open a DOCX editor before scrolling");
            office.scrollTo({top:0,behavior:"instant"});
          } else if (targetName === "document-bottom") {
            if (!office) throw new Error("open a DOCX editor before scrolling");
            office.scrollTo({top:office.scrollHeight,behavior:"instant"});
          }
          else if (targetName === "suggestion-panel") {
            if (!office) throw new Error("open a DOCX editor before scrolling");
            const panel = office.querySelector<HTMLElement>('.selection-assist[data-suggest-open="true"]');
            if (!panel) throw new Error("no DOCX suggestion panel is open");
            panel.scrollIntoView({block:"nearest",inline:"nearest"});
          } else throw new Error("scroll target is outside the allowlist");
          await settle();
        } else if (command.action === "list_files" || command.action === "search") {
          const query = command.action === "search" ? String(command.args?.query || "") : "";
          if (command.action === "search" && modal === "search") {
            const searchInput = document.querySelector<HTMLInputElement>('[role="dialog"][data-debug-dialog="search"] input[role="combobox"]');
            if (!searchInput) throw new Error("the current app search input is unavailable");
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")?.set;
            if (!setter) throw new Error("the app search input is unavailable");
            setter.call(searchInput,query);
            searchInput.dispatchEvent(new Event("input",{bubbles:true}));
            await settle();
            if (!query || (!document.querySelector('[role="dialog"][data-debug-dialog="search"] [role="option"]') &&
              !document.querySelector('[role="dialog"][data-debug-dialog="search"] [role="status"]'))) throw new Error("the app search results did not reach a stable result state");
          } else {
            const listed = await api.files(controlWorkspace);
            const filter = query.trim().toLowerCase();
            const expectedRows = listed.files.filter(path => path.toLowerCase().includes(filter)).length +
              (current?.changes || []).filter(change => change.path.toLowerCase().includes(filter)).length;
            setFiles(listed.files);
            setActivePanel("workspace"); setSelected(null); setDrawer(true); setDrawerExpanded(false);
            setFileQuery(query);
            await settle();
            await new Promise<void>((resolve,reject) => {
              const started = performance.now();
              const check = () => {
                if (document.querySelectorAll(debugFileRowSelector).length === expectedRows) resolve();
                else if (performance.now() - started > 3000) reject(new Error("workspace file list did not reach the requested result count"));
                else requestAnimationFrame(check);
              };
              requestAnimationFrame(check);
            });
          }
        } else if (command.action === "cancel") {
          if (debugMcpDialog === "discard") {
            const response = await runEditorOperation({action:"resolve_discard",path:file,choice:"cancel"});
            if (!response.ok) throw new Error(response.error || "dialog cancel failed");
            setDebugMcpDialog(null);
          } else if (document.querySelector('dialog.delivery-list[open]')) {
            await closeDeliveriesDialog();
          } else if (modal) {
            const previous = debugNavigationStack.current.pop();
            if (previous) { setActivePanel(previous.activePanel); setSelected(previous.selected); setDrawer(previous.drawer); setFile(previous.file); setWorkspaceFile(previous.workspaceFile); setSettingsEntry(previous.settingsEntry); }
            const closeButton = modal === "search"
              ? document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close search"], [role="dialog"] button[aria-label="关闭搜索"]')
              : document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"], [role="dialog"] button[aria-label="关闭"]');
            if (!closeButton) throw new Error("the current dialog has no allowlisted close control");
            closeButton.click();
            if (previous?.modal === "settings" && modal === "skills") {
              await waitForDebugDialog("settings");
            } else {
              await waitForDebugDialog(null);
            }
          } else {
            setFileQuery(""); setSidebarOpen(false);
          }
          await settle();
        } else if (command.action === "navigate") {
          if (command.path) {
            const listed = await api.files(controlWorkspace);
            if (!listed.files.includes(command.path)) throw new Error("file is not in the enabled workspace");
            if (file && file !== command.path && previewDirty) throw new Error("unsaved workbook changes; use discard to review the confirmation before navigating");
            if (!showFile(command.path)) throw new Error("navigation was cancelled because the current preview has unsaved changes");
          } else {
            if (file && previewDirty) throw new Error("unsaved workbook changes; use discard to review the confirmation before navigating");
            setActivePanel("workspace"); setSelected(null); setFile(""); setWorkspaceFile(false); setDrawer(true);
          }
        } else if (command.action === "back") {
          if (document.querySelector('dialog.delivery-list[open]')) {
            await closeDeliveriesDialog();
          } else if (modal) {
            const closeButton = modal === "search"
              ? document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close search"], [role="dialog"] button[aria-label="关闭搜索"]')
              : document.querySelector<HTMLButtonElement>('[role="dialog"] .modal-head button[aria-label="Close"], [role="dialog"] .modal-head button[aria-label="关闭"]');
            if (!closeButton) throw new Error("the current dialog has no normal close control");
            const previous = debugNavigationStack.current.pop();
            closeButton.click();
            if (previous?.modal === "settings" && modal === "skills") {
              await waitForDebugDialog("settings");
            } else {
              await waitForDebugDialog(null);
            }
          } else if (file && previewDirty) {
            throw new Error("unsaved workbook changes; use discard to review the confirmation before going back");
          } else if (file) {
            if (!(await returnToFileList())) throw new Error("back navigation was cancelled because the current preview has unsaved changes");
          } else {
            setDrawer(false); setActivePanel("workspace");
          }
        } else if (command.action === "edit_cell") {
          const path = command.args?.path || "";
          const address = command.args?.address || "";
          const value = command.args?.value ?? "";
          if (!path.toLowerCase().endsWith(".xlsx")) throw new Error("cell edit requires an XLSX file");
          const listed = await api.files(controlWorkspace);
          if (!listed.files.includes(path)) throw new Error("file is not in the enabled workspace");
          if (file && file !== path && previewDirty) throw new Error("unsaved workbook changes; use discard to review the confirmation before opening another file");
          if (!showFile(path)) throw new Error("opening the workbook was cancelled by the current unsaved changes dialog");
          await new Promise<void>((resolve,reject) => {
            const started = performance.now();
            const check = () => {
              if (document.querySelector('[data-testid="office-document-editor"]')) resolve();
              else if (performance.now()-started > 10000) reject(new Error("workbook editor did not become ready"));
              else requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          });
          if (!document.querySelector('[data-testid="document-editor"]') && !document.querySelector('[data-testid="office-document-editor"]')) throw new Error("workbook editor did not become ready");
          const alreadyEditing = !!document.querySelector('[data-testid="discard-edit"]');
          if (!alreadyEditing && !document.querySelector('[data-testid="edit-document"]')) throw new Error("workbook is read-only; save a copy before editing cells");
          if (!alreadyEditing) {
            await waitForMcpReady('[data-testid="document-editor"][data-dev-mcp-ready="true"]',"document editor");
            const started = await runEditorOperation({action:"start_edit",path});
            if (!started.ok) throw new Error(started.error || "edit could not start");
          }
          await new Promise<void>((resolve,reject) => {
            const began = performance.now();
            const check = () => {
              if (document.querySelector('[data-testid="office-sheet-grid"]')) resolve();
              else if (performance.now()-began > 10000) reject(new Error("editable workbook grid did not become ready"));
              else requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          });
          await waitForMcpReady('[data-testid="office-document-editor"][data-dev-mcp-ready="true"]',"workbook editor");
          const edited = await runEditorOperation({action:"edit_cell",path,address,value});
          if (!edited.ok) throw new Error(edited.error || "cell edit failed");
          setPreviewDirty(true);
          await settle();
        } else if (command.action === "discard") {
          const response = await runEditorOperation({action:"discard",path:file});
          if (!response.ok) throw new Error(response.error || "discard confirmation could not open");
          setDebugMcpDialog(response.dialog || "discard");
          await settle();
        } else if (command.action === "resolve_discard") {
          const response = await runEditorOperation({action:"resolve_discard",path:file,choice:command.args?.choice as "confirm"|"cancel"|undefined});
          if (!response.ok) throw new Error(response.error || "discard dialog could not be resolved");
          setDebugMcpDialog(null);
          if (command.args?.choice === "confirm") { setPreviewDirty(false); setFile(""); setWorkspaceFile(false); }
          await settle();
        } else if (command.action === "save_copy") {
          const response = await runEditorOperation({action:"save_copy",path:file,name:command.args?.name});
          if (!response.ok) throw new Error(response.error || "save copy failed");
          if (!response.path) throw new Error("save copy did not return a workspace file path");
          setFile(response.path); setWorkspaceFile(true); setPreviewDirty(false);
          const listed = await api.files(controlWorkspace); setFiles(listed.files);
          await settle();
        } else if (command.action === "reopen") {
          const path = command.args?.path || "";
          const listed = await api.files(controlWorkspace);
          if (!listed.files.includes(path)) throw new Error("file is not in the enabled workspace");
          if (file && file !== path && previewDirty) throw new Error("unsaved workbook changes; use discard to review the confirmation before reopening another file");
          if (file && file !== path && !closeDrawer()) throw new Error("reopen was cancelled because the current preview has unsaved changes");
          await settle();
          if (!showFile(path)) throw new Error("reopen was cancelled");
          await new Promise<void>((resolve,reject) => {
            const started = performance.now();
            const check = () => {
              if (document.querySelector('[data-testid="document-editor"]') || document.querySelector('[data-testid="office-document-editor"]')) resolve();
              else if (performance.now()-started > 10000) reject(new Error("reopened preview did not become ready"));
              else requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          });
          await settle();
        } else if (command.action === "set_draft" || command.action === "clear_draft") {
          if (modal || busy) throw new Error("close the current dialog and wait for the task to finish before changing the draft");
          const textarea = input.current;
          if (!textarea || !textarea.isConnected || textarea.readOnly) throw new Error("the task composer is unavailable");
          const next = command.action === "clear_draft" ? "" : (command.args?.text ?? "");
          if (next.length > 20000) throw new Error("draft text exceeds the allowed size");
          textarea.focus({preventScroll:true});
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")?.set;
          if (!setter) throw new Error("the task composer input is unavailable");
          setter.call(textarea,next);
          textarea.dispatchEvent(new Event("input",{bubbles:true}));
          await settle();
          if (textarea.value !== next) throw new Error("the task composer did not retain the requested draft");
        } else if (command.action === "new_task") {
          const start = document.querySelector<HTMLButtonElement>('[data-testid="new-task"]');
          if (!start || start.disabled || busy) throw new Error("the normal New task control is unavailable");
          start.click();
          await settle();
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          const afterNewTask = debugStateRef.current;
          if (afterNewTask.page !== "workspace" || afterNewTask.documentOpen === true || afterNewTask.dialogOpen === true || afterNewTask.selectionPresent === true) {
            throw new Error("the normal New task action did not open an independent draft");
          }
        } else if (command.action === "set_ask_mode") {
          const ask = document.querySelector<HTMLButtonElement>('[data-testid="intent-ask"]');
          if (!ask || ask.disabled) throw new Error("the normal Ask mode control is unavailable");
          if (ask.getAttribute("aria-pressed") !== "true") ask.click();
          const started = performance.now();
          while (performance.now() - started < 3000 && ask.getAttribute("aria-pressed") !== "true") {
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          }
          if (ask.getAttribute("aria-pressed") !== "true") throw new Error("Ask mode did not become selected");
        } else if (command.action === "submit_ask") {
          const ask = document.querySelector<HTMLButtonElement>('[data-testid="intent-ask"]');
          const textarea = input.current;
          const send = document.querySelector<HTMLButtonElement>('.composer-right button.send-button:not(.stop-button)');
          if (ask?.getAttribute("aria-pressed") !== "true") throw new Error("select Ask mode before sending");
          if (!textarea || !textarea.value.trim()) throw new Error("enter a question before sending");
          if (busy || uploads > 0 || files.length > 0 || skill || repeatOf || modal || (current && !isTerminal(current.status))) {
            throw new Error("the isolated Ask composer must be idle, with no dialog, attachment, skill, history repeat, or active task");
          }
          if (io.selection.desktop || io.selection.browser || !send || send.disabled) throw new Error("the normal Ask send control is unavailable or a tool target is selected");
          const before = await api.state(true);
          const previousTaskIds = new Set(before.tasks.map(task => task.id));
          send.click();
          const started = performance.now();
          let accepted = false;
          while (performance.now() - started < 10000) {
            const observed = await api.state(true);
            const submitted = observed.tasks.find(task => !previousTaskIds.has(task.id) && task.intent === "ask" && task.workspace === controlWorkspace);
            if (submitted) {
              accepted = true;
              break;
            }
            if (document.querySelector('[role="alert"],.error-banner') && textarea.value.trim()) {
              throw new Error("the normal Ask send path reported an error before creating a task");
            }
            if (document.querySelector('.modal-card[role="dialog"][data-debug-dialog="settings"] .setup-return')) {
              throw new Error("AI setup is required; the normal send path kept the draft and opened setup");
            }
            await new Promise(resolve => window.setTimeout(resolve, 75));
          }
          if (!accepted) throw new Error("the normal Ask send path did not create a new bound Ask task");
        } else if (command.action === "stop_ask") {
          const stop = document.querySelector<HTMLButtonElement>('.composer-right button.stop-button');
          if (!stop || stop.disabled || !(current && !isTerminal(current.status))) throw new Error("there is no active Ask task to stop");
          stop.click();
          const started = performance.now();
          while (performance.now() - started < 10000) {
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            if (!document.querySelector('.composer-right button.stop-button')) break;
          }
          if (document.querySelector('.composer-right button.stop-button')) throw new Error("the normal Stop control did not finish cancelling the Ask task");
        } else if (command.action === "set_panel") {
          const panel = command.args?.panel;
          const requested = command.args?.state;
          if (!["model","tools","permissions"].includes(panel || "") || !["open","closed"].includes(requested || "")) throw new Error("panel or requested state is outside the allowlist");
          if (requested === "closed") {
            if (modal === "settings") {
              const close = document.querySelector<HTMLButtonElement>('.modal-card[role="dialog"] .modal-head button[aria-label="Close"], .modal-card[role="dialog"] .modal-head button[aria-label="关闭"]');
              if (!close) throw new Error("AI settings panel has no normal close control");
              close.click();
              await waitForDebugDialog(null);
            }
          } else {
            if (modal && modal !== "settings") throw new Error("close the current dialog before opening an AI settings panel");
            if (modal !== "settings") {
              let opener = panel === "model" ? document.querySelector<HTMLButtonElement>(".composer-card .model-link") : null;
              if (!opener) {
                setSidebarOpen(true);
                await settle();
                opener = document.querySelector<HTMLButtonElement>('button[data-testid="open-settings"]');
              }
              if (!opener || opener.disabled) throw new Error("the normal AI settings opener is unavailable");
              opener.focus({preventScroll:true});
              opener.click();
              await new Promise<void>((resolve,reject) => {
                const started = performance.now();
                const check = () => {
                  if (document.querySelector('.modal-card[role="dialog"]')) resolve();
                  else if (performance.now() - started > 3000) reject(new Error("AI settings panel did not open"));
                  else requestAnimationFrame(check);
                };
                requestAnimationFrame(check);
              });
            }
            if (panel === "model") {
              setSettingsEntry("model");
            } else {
              setSettingsEntry("general");
              await settle();
              if (panel === "permissions") {
                const area = document.querySelector<HTMLButtonElement>('.modal-card[role="dialog"] button[data-testid="settings-area-agent"]');
                if (!area) throw new Error("the normal agent and access settings section is unavailable");
                area.click();
                await settle();
              }
              const target = panel === "tools" ? document.querySelector<HTMLElement>('.modal-card[role="dialog"] .settings-tools') : document.querySelector<HTMLElement>('.modal-card[role="dialog"] .access-mode-group');
              if (!target) throw new Error("the requested settings section is unavailable");
              target.scrollIntoView({block:"start"});
              const pane = target.closest<HTMLElement>(".settings-pane");
              const waitStarted = performance.now();
              let reached = false;
              while (performance.now() - waitStarted < 3000) {
                await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
                const bounds = pane?.getBoundingClientRect();
                const rect = target.getBoundingClientRect();
                const area = document.querySelector<HTMLElement>('.modal-card[role="dialog"] .settings-layout nav button[aria-current="location"]')?.dataset.settingsArea;
                if (bounds && area === "agent" && rect.bottom > bounds.top && rect.top < bounds.bottom) {
                  reached = true;
                  break;
                }
              }
              if (!reached) {
                throw new Error("the requested settings control did not become visible in its normal settings section");
              }
            }
          }
        } else {
          const png = await capture(command.id);
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          await api.debugMcpAck(controlWorkspace,{id:command.id,state:statePayload(),png});
          return;
        }
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        setDebugMcpError("");
        await api.debugMcpAck(controlWorkspace,{id:command.id,state:statePayload()});
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : "app MCP operation failed";
        setDebugMcpError(message);
        await settle();
        try { await api.debugMcpAck(controlWorkspace,{id:command.id,state:statePayload(),error:message}); } catch { /* The caller times out fail-closed if the bridge disappeared. */ }
      }
    };
    const poll = async () => {
      try {
        const response = await api.debugMcpPending(controlWorkspace);
        if (!cancelled && response.command) void process(response.command);
      } catch { /* The app host may have closed. */ }
      if (!cancelled) timer = window.setTimeout(poll,120);
    };
    void syncState();
    timer = window.setTimeout(poll,120);
    return () => { cancelled=true; window.clearTimeout(timer); };
	}, [state?.debugMCP,state?.debugMCPWorkspace,state?.local,state?.loopbackAITest,workspace,file,modal,previewDirty,nativeDirty,busy,error,authError,debugMcpDialog,debugMcpError,activePanel,selected,drawer,savedDrafts,showFile,closeDrawer,intent,files,skill,repeatOf,current?.status,skillInstallPreview,skillInstallInline,skillLinkAwaiting,skillInstallNotice,appsManagerLaunchState]);

  if (loading)
    return (
      <div className="boot-screen">
        <img className="brand-mark" src="/lite-cowork-icon.png" alt="Lite Cowork" />
        <span>{c.loading}</span>
      </div>
    );
  const retryState = async () => {
    setRetryingState(true);
    try {
      const next = await loadState(aiEngaged || modal === "settings");
      if (!state && next) syncProviderConfig(next);
    }
    finally { setRetryingState(false); }
  };
  const retryLabel = retryingState ? c.loading : lang === "zh" ? "重试" : "Retry";
  const openApps = (appId?: string) => {
    if (openingApps) return Promise.resolve(false);
    const attempt = (async () => {
      setRetryApp(appId);
      setOpeningApps(true);
      setAppsManagerLaunchState("starting");
      try {
        await api.openApps(appId);
        setSidebarOpen(false);
        setError(previous => previous === appsError ? "" : previous);
        setAppsManagerLaunchState("started");
        return true;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "";
        setError(/Lite App Manager|WebView2 host/i.test(message) ? appsUnavailableError : appsError);
        setAppsManagerLaunchState("failed");
        return false;
      } finally {
        setOpeningApps(false);
      }
    })();
    appsOpenAttempt.current = attempt;
    return attempt;
  };
  if (!state && refreshFailure)
    return (
      <main className="auth-screen">
        <div className="auth-card">
          <div className="access-brand"><img src="/lite-cowork-icon.png" alt="" /> Lite Cowork</div>
          <h1>{refreshFailure === "forbidden"
            ? lang === "zh" ? "访问被拒绝" : "Access denied"
            : lang === "zh" ? "无法加载工作区" : "Could not load the workspace"}</h1>
          <p role="alert">{refreshFailure === "forbidden"
            ? lang === "zh" ? "请从 Windows 开始菜单重新打开 Lite Cowork。" : "Reopen Lite Cowork from the Windows Start menu."
            : lang === "zh" ? "请检查 Lite Cowork 本地服务是否正在运行，然后重试。" : "Check that the Lite Cowork local service is running, then try again."}</p>
          <button className="primary-button" disabled={retryingState} onClick={retryState}>{retryLabel}</button>
        </div>
      </main>
    );
  if (!state)
    return (
      <main className="auth-screen">
        <div className="auth-card">
          <img className="brand-mark" src="/lite-cowork-icon.png" alt="Lite Cowork" />
          <h1>{c.signIn}</h1>
          <p id="access-hint">{c.tokenHint}</p>
          <form
            aria-busy={connecting}
            onSubmit={async (e) => {
              e.preventDefault();
              if (connecting || !token.trim()) return;
              setConnecting(true);
              setAuthError("");
              try {
                await api.authLocal(token);
                setToken("");
                syncProviderConfig(await loadState());
              } catch (ex) {
                if (ex instanceof ApiError && ex.status === 403) {
                  setToken("");
                  setRefreshFailure("forbidden");
                } else {
                  setAuthError(c.unauth);
                }
              } finally {
                setConnecting(false);
              }
            }}
          >
            <label className="auth-label">
              {c.token}
              <input
                autoFocus
                type="password"
                autoComplete="off"
                readOnly={connecting}
                aria-invalid={!!authError}
                aria-describedby={authError ? "access-hint access-error" : "access-hint"}
                value={token}
                onChange={(e) => { setToken(e.target.value); setAuthError(""); }}
                placeholder={lang === "zh" ? "输入本地访问令牌" : "Enter local access token"}
              />
            </label>
            {authError && <div id="access-error" role="alert">{localizeError(authError)}</div>}
            <button className="primary-button" type="submit" disabled={connecting || !token.trim()}>
              {connecting ? (lang === "zh" ? "正在连接…" : "Connecting…") : c.connect}
              <ArrowUpRight size={15} />
            </button>
          </form>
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
  const applicationTools = <>
          {appsAvailable && <>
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
          </>}
            <button
              className="nav-row"
              data-testid="open-settings"
              aria-label={c.settings}
              title={c.settings}
              onClick={() => {setSidebarOpen(false); void openSettings();}}
            >
              <Settings2 size={16} />{c.settings}
            </button>
  </>;
  const isTaskHome = !current && !nativeDocument && activePanel === "workspace";
  const modePicker = (
    <div className="task-intent" role="group" aria-label={lang==="zh"?"任务模式":"Mode"}>
      <button data-testid="intent-ask" disabled={busy || !!uploads || !!repeatOf} aria-pressed={asking}
        onClick={()=>{setIntent("ask"); setWriteFolder(""); io.select({}); setSkill(""); setSuggestions(null); input.current?.focus()}}>
        {lang==="zh"?"问一问":"Ask"}
      </button>
      <button data-testid="intent-work" disabled={busy} aria-pressed={!asking} onClick={()=>{setIntent("work");input.current?.focus()}}>
        {lang==="zh"?"帮我干活":"Work"}
      </button>
      {asking && <small>{lang==="zh"?"只使用对话内容，不读取文件或操作电脑。":"Conversation only. No file or desktop access."}</small>}
    </div>
  );
  return (
    <EditorLanguage.Provider value={lang}>
    <div className={`app-shell ${collapsed ? "rail-hidden" : ""}`} data-theme={theme}
      style={{ "--rail-width": railWidth + "px" } as React.CSSProperties}>
      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        <div className="sidebar-head">
          <div className="brand-lockup">
            <img className="brand-mark" src="/lite-cowork-icon.png" alt="" />
            <span>Lite Cowork</span>
          </div>
          <button
            className="icon-button mobile-only"
            aria-label={lang === "zh" ? "关闭菜单" : "Close menu"}
            onClick={() => {setSidebarOpen(false); if (window.innerWidth >= 600) setCollapsed(true);}}
          >
            <X size={17} />
          </button>
        </div>
        <Deliveries zh={lang==="zh"} tasks={tasks} folders={state.workspaces} open={activateTask}/>
        {state.local && <button className="nav-row" data-testid="nav-skills" onClick={()=>{requestRecipe("");setRecipeSource(undefined);setModal("recipes")}}>
          <Sparkles size={16}/>{lang==="zh"?"我的技能":"My skills"}
        </button>}
        {state.local && <button className="nav-row" data-testid="nav-schedules" onClick={()=>{setScheduledRecipe(undefined);setModal("schedules")}}>
          <History size={16}/>{lang==="zh"?"定时任务":"Schedules"}
        </button>}
        <button className={`new-task-button ${selected === null ? "current" : ""}`} aria-current={selected === null ? "page" : undefined} data-testid="new-task" title={lang === "zh" ? "新建任务（Ctrl K）" : "New task (Ctrl K)"} onClick={createThread}>
          <MessageSquarePlus size={16} />
          <span>{c.new}</span>
          <kbd>Ctrl K</kbd>
        </button>
        <button
          title={lang === "zh" ? "搜索任务与文件（Ctrl /）" : "Search tasks and files (Ctrl /)"}
          className="nav-row"
          data-testid="nav-search"
          onClick={() => {
            openSearch();
          }}
        >
          <Search size={16} />
          {c.search}
          <kbd>Ctrl /</kbd>
        </button>
        <div className="rail-section">
          <button disabled={!state.workspaces.length} aria-expanded={projectsOpen} onClick={() => setProjectsOpen(!projectsOpen)}><ChevronRight size={14}/>{c.projects}</button>
          <button title={c.addFolder} aria-label={c.addFolder} onClick={async () => {
            if (busy) return;
            const added = await addWorkspace(true);
            if (added) { setSidebarOpen(false); setProjectOnly(true); setProjectsOpen(true); }
          }}><Plus size={16}/></button>
        </div>
        {!state.workspaces.length && <button className="nav-row rail-add" onClick={() => void addWorkspace(true)}>
          <FolderOpen size={15}/>{c.addFolder}
        </button>}
        <div className="project-list" hidden={!projectsOpen}>
          {state.workspaces.length ? (
            state.workspaces.map((w) => (
              <button
                key={w.id}
                className={`project-row ${workspace === w.id ? "selected" : ""}`}
                onClick={() => {
                  if (busy || !leaveDocument()) return;
                  restoreDraft("project:" + w.id);
                  setDrawer(true); setFileQuery(""); setAIEngaged(true);
                  setProjectOnly(true);
                  setWorkspace(w.id);
                  setActivePanel("workspace");
                  setSelected(null);
                  setFile("");
                  setWorkspaceFile(false);
                  setSidebarOpen(false);
                }}
              >
                <Folder size={15} />
                <span>{w.name}</span>
                {workspace === w.id && <span className="project-dot" />}
              </button>
            ))
          ) : null}
        </div>
        <div className="rail-section">
          <button aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}><ChevronRight size={14}/>{c.recents}</button>
          {projectOnly && <button onClick={() => setProjectOnly(false)}>{lang === "zh" ? "全部" : "All"}</button>}
        </div>
        <div className="thread-list">
          {historyOpen && visibleTasks.length === 0 && <p className="rail-empty">
            {lang === "zh" ? "开始任务后，可在这里继续。" : "Your tasks will appear here."}
          </p>}
          {historyOpen && visibleTasks.map((task) => (
            <div className="history-item" key={task.id}>
            <button
              aria-current={activePanel === "workspace" && !nativeDocument && selected === task.id ? "page" : undefined}
              className={`thread-row ${activePanel === "workspace" && !nativeDocument && selected === task.id ? "active" : ""}`}
              onClick={() => activateTask(task)}
              title={task.prompt + " · " + task.status}
            >
              <span className={`task-status ${task.status}`} />
              <span>{taskLabel(task)}</span>
              {pinned.includes(task.id) && <Pin size={12}/>}
            </button>
            <div className="task-actions">
              <button aria-label={(lang === "zh" ? "任务选项 " : "Task options ") + taskLabel(task)}
                aria-expanded={taskMenu === task.id}
                onClick={() => setTaskMenu(taskMenu === task.id ? null : task.id)}><MoreHorizontal size={15}/></button>
              {taskMenu === task.id && <div className="history-options">
                <button onClick={() => {
                  setPinned(ids => ids.includes(task.id) ? ids.filter(id => id !== task.id) : [...ids,task.id]);
                  setTaskMenu(null);
                }}>{pinned.includes(task.id) ? (lang === "zh" ? "取消置顶" : "Unpin") : (lang === "zh" ? "置顶" : "Pin")}</button>
                <button onClick={async () => {
                  setTaskMenu(null);
                  try { await navigator.clipboard.writeText(task.prompt); }
                  catch { setError(lang === "zh" ? "无法复制任务" : "Could not copy task"); }
                }}>{lang === "zh" ? "复制内容" : "Copy prompt"}</button>
              </div>}
            </div>
            </div>
          ))}
        </div>
        <div className="rail-tools">
        {workspace && <button className={drawer && activePanel === "workspace" ? "nav-row active" : "nav-row"} data-testid="open-documents"
          onClick={() => { setSidebarOpen(false); setActivePanel("workspace"); setDrawer(true); }}>
          <FolderOpen size={16}/>{lang === "zh" ? "浏览文件" : "Browse files"}
        </button>}
          {applicationTools}
          <button className={activePanel === "brain" ? "nav-row active" : "nav-row"} data-testid="nav-brain" onClick={() => {
            memoryFromSettings.current = false;
            setSidebarOpen(false);
            setActivePanel("brain");
          }}><Brain size={16}/>{c.brain}</button>
        </div>
        <div className="rail-resizer" role="separator" aria-orientation="vertical" tabIndex={0}
          aria-label={lang === "zh" ? "调整侧栏宽度" : "Resize sidebar"} aria-valuemin={210} aria-valuemax={360} aria-valuenow={railWidth}
          onKeyDown={e => { if (["ArrowLeft","ArrowRight"].includes(e.key)) setRailWidth(Math.min(360, Math.max(210, railWidth + (e.key === "ArrowLeft" ? -10 : 10)))); }}
          onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setRailWidth(Math.max(210,Math.min(360,e.clientX))); }}/>
      </aside>
      {sidebarOpen && (
        <button
          className="mobile-shade"
          aria-label={lang === "zh" ? "关闭菜单" : "Close menu"}
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <main className={`main-column ${isTaskHome ? "task-home" : ""}`}>
        <VoiceDraft zh={lang==="zh"} folder={activeFolder?.path || activeFolder?.name}
          blocked={!!modal || busy || !!nativeDocument || activePanel!=="workspace"}
          insert={text=>{setPrompt(old=>old ? old+" "+text : text);setAIEngaged(true);setSidebarOpen(false);requestAnimationFrame(()=>input.current?.focus())}}/>
        <WindowBar zh={lang === "zh"}>
          <button
            className="icon-button mobile-only"
            data-testid="menu" aria-expanded={sidebarOpen}
            onClick={() => {if (window.innerWidth >= 600) setCollapsed(false); else setSidebarOpen(true);}}
            aria-label={lang === "zh" ? "菜单" : "Menu"}
          >
            <Menu size={18} />
          </button>
          <div className="breadcrumbs">
            <span>{activePanel === "brain" ? c.brain : nativeDocument?.name ||
              (current || projectOnly ? state.workspaces.find(w => w.id === workspace)?.name || c.projects : c.new)}</span>
            {activePanel === "workspace" && !nativeDocument && current && (
              <>
                <ChevronRight size={13} />
                <span className="crumb-current">{taskLabel(current)}</span>
              </>
            )}
          </div>
          <div className="top-actions">
            {io.status?.pending?.filter(p => state.tasks.some(t => t.id === p.task && !isTerminal(t.status)) && (p.task !== selected || nativeDocument || activePanel !== "workspace")).slice(0, 1).map(p => (
              <button key={p.id} className="top-action" onClick={() => activateTask(state.tasks.find(t => t.id === p.task)!)}>
                <ShieldCheck size={16}/>{lang === "zh" ? "查看操作请求" : "Review action"}
              </button>
            ))}
            {(activePanel !== "brain" && (nativeDocument || current)) && <><button className="top-action" aria-label={lang === "zh" ? "打开文件" : "Open file"} disabled={openingNativeFile} onClick={() => void openNativeFile()}>
              <FolderOpen size={17} /><span>{lang === "zh" ? "打开文件" : "Open file"}</span>
            </button>
            <button
              className="top-action new-document-trigger"
              title={lang === "zh" ? "新建文档" : "New document"}
              aria-label={lang === "zh" ? "新建文档" : "New document"}
              onClick={createNativeDraft}
            >
              <FilePlus2 size={17} />
              <span>{lang === "zh" ? "新建文档" : "New document"}</span>
            </button>
            </>}
          </div>
        </WindowBar>
        {(error || refreshFailure) && (
          <div className="toast-stack">
            {refreshFailure && (
              <div className="toast">
                <span role="alert">{lang === "zh"
                  ? "无法刷新工作区。请检查本地服务后重试。"
                  : "Could not refresh the workspace. Check the local service and try again."}</span>
                <button disabled={retryingState} onClick={retryState}>{retryLabel}</button>
                <button aria-label={c.close} title={c.close} onClick={() => setRefreshFailure(null)}>
                  <X size={14} />
                </button>
              </div>
            )}
            {error && (
              <div className="toast">
                <span role="alert">{localizeError(error)}</span>
                {error === appsError && (
                  <button disabled={openingApps} onClick={() => void openApps(retryApp)}>{lang === "zh" ? "重试" : "Retry"}</button>
                )}
                <button aria-label={c.close} title={c.close} onClick={() => setError("")}>
                  <X size={14} />
                </button>
              </div>
            )}
          </div>
        )}
        {activePanel === "brain" && <section className="workspace-content">
            <Suspense
              fallback={<div className="viewer-loading">{c.loading}</div>}
            >
              <BrainPanel
                backToSettings={memoryFromSettings.current}
                workspace={workspace}
                skills={state.skills}
                onClose={() => {setActivePanel("workspace"); if (memoryFromSettings.current) setModal("settings"); memoryFromSettings.current = false;}}
              />
            </Suspense>
        </section>}
        <section className="workspace-content" style={activePanel === "brain" ? {display:"none"} : undefined} onDragOver={(event) => event.preventDefault()} onDrop={(event) => void dropLocalFile(event)}>
          {nativeDocument ? (
            <Suspense fallback={<div className="viewer-loading">{c.loading}</div>}>
              <FileViewer workspace="" path={nativeDocument.name} nativeDocument={nativeDocument}
                location={nativeDocument.path}
                onNativeSaved={(saved: NativeDocument) => { setNativeDocument(saved); void loadRecentFiles(); }}
                onDirtyChange={setNativeDirty}
                onClose={() => {setNativeDirty(false); setNativeDocument(null);}} />
            </Suspense>
          ) : !current ? (
            <div className="home-view home-content">
              <h1><img className="workspace-symbol" src="/lite-cowork-icon.png" alt="" />
                {lang === "zh" ? "你想处理什么任务？" : "What would you like to work on?"}</h1>
              {savedDrafts.some(d => d.workspace === workspace) && <div className="project-context">
                <strong>{lang === "zh" ? "草稿" : "Drafts"}</strong>
                {savedDrafts.map((draft,index) => draft.workspace === workspace &&
                  <button key={index} data-testid="saved-project-draft" disabled={busy} title={draft.prompt} onClick={() => {
                    setSavedDrafts(old => old.filter(item => item !== draft));
                    keepProjectDraft(workspace);
                    setPrompt(draft.prompt);
                    setIntent("work");
                    setIntent(draft.intent);
                    setSkill(draft.skill);
                    setRepeatOf(draft.repeatOf);
                    input.current?.focus();
                  }}>{draft.prompt.slice(0,45)}</button>)}
              </div>}
              {projectOnly && <div className="project-context">
                <strong>{state.workspaces.find(w => w.id === workspace)?.name}</strong>
                <button onClick={() => setDrawer(true)}>{c.files}</button>
                {tasks.filter(t => t.workspace === workspace).slice(0,3).map(t =>
                  <button key={t.id} onClick={() => activateTask(t)}>{taskLabel(t)}</button>)}
              </div>}
              <div className="file-first-actions">
                  {state.local && (
                    <button
                      className="primary-button"
                      data-testid="open-workspace"
                      disabled={busy || !!uploads}
                      onClick={async () => {
                        if (await addWorkspace(true)) {
                          setProjectOnly(true);
                          setProjectsOpen(true);
                          setSidebarOpen(false);
                          setAIEngaged(true);
                          setFileQuery("");
                          setDrawer(true);
                        }
                      }}
                    >
                      <FolderOpen size={17} />
                      {lang === "zh" ? "打开工作文件夹" : "Open work folder"}
                    </button>
                  )}

                <button data-testid="open-native-file" className="primary-button" disabled={openingNativeFile} onClick={() => void openNativeFile()}><FolderOpen size={17}/>{lang === "zh" ? "打开文件" : "Open file"}</button>
                <button data-testid="new-native-draft" className="secondary-button" onClick={createNativeDraft}><FilePlus2 size={17}/>{lang === "zh" ? "新建文档" : "New document"}</button>
              </div>
              {lang === "zh" && state?.local && !projectOnly && <WorkSamples/>}
              {recentFiles.length > 0 && (
                <div className="file-first-recent" data-testid="recent-files">
                  <header><b>{lang === "zh" ? "最近文件" : "Recent files"}</b></header>
                  {recentFiles.map((recent) => <button data-testid="recent-file-open" key={recent.id} title={recent.path || recent.name} aria-label={recent.path ? `${recent.name}, ${recent.path}` : recent.name} onClick={() => void openRecentFile(recent)}><FileText size={15}/><span className="file-first-recent-details"><strong>{recent.name}</strong>{recent.path && <small>{recent.path}</small>}</span><ChevronRight size={15}/></button>)}
                </div>
              )}

            </div>
          ) : (
            <div className="thread-view">
              <div className="thread-scroll" ref={threadScroll}>
                <div className="thread-request">
                  <div className="user-avatar">{c.user.slice(0, 1)}</div>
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
                        <Sparkles size={12} />
                        {current.skill}
                      </span>
                    )}
                    {state.local && !current.chatOnly && current.intent!=="ask" && current.engine!=="local" && (current.status==="applied" || (current.status==="done"&&!current.changes.length)) &&
                      <button className="repeat-task-button" onClick={()=>{requestRecipe("");setRecipeSource(current);setModal("recipes")}}>
                        <Sparkles size={14}/>{lang==="zh"?"保存为技能":"Save as skill"}
                      </button>}
                    {current.status === "applied" && current.engine !== "local" && <button className="repeat-task-button" data-testid="repeat-ai-task" onClick={() => { setIntent("work"); keepProjectDraft(current.workspace); setRepeatOf(current.id); setPrompt(current.prompt); setWorkspace(current.workspace); setEngine(engineForProvider(providerConfig.provider, current.engine === "codex" ? "codex" : "claude")); setSkill(current.skill || ""); setSelected(null); setAIEngaged(true); }}><RefreshCw size={14}/>{lang === "zh" ? "再做一次" : "Do it again"}</button>}
                  </div>
                </div>
                <div className={`agent-card ${current.status}`}>
                  <div className="agent-card-head">
                    <div className="engine-avatar">
                      {current.engine === "claude" ? (
                        "C"
                      ) : (
                        <Command size={14} />
                      )}
                    </div>
                    <div className="agent-status">
                      <b>
                        {current.engine === "local" ? "Lite Cowork" : current.engine === "claude" ? "Claude Code" : "Codex"}
                      </b>
                      <span role="status" aria-live="polite" aria-atomic="true">
                        <i className={`status-dot ${current.status}`} />
                        {c[current.status] || current.status}
                      </span>
                    </div>
                    <button
                      className="more-button"
                      title={c.events}
                      onClick={() => setShowTools((v) => !v)}
                    >
                      <Activity size={16} />
                    </button>

                  </div>
                  {tools.length > 0 && (
                    <div className="tool-events">
                      <button
                        className="tool-toggle"
                        onClick={() => setShowTools((v) => !v)}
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
                      {showTools && (
                        <div className="tool-list">
                          {tools.map((item) => (
                            <div key={item.seq} className="tool-event">
                              <span className="tool-bullet" />
                              <code>{serviceText(item.text)}</code>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {billingSummary.values.length > 0 && (
                    <details className="billing-card">
                      <summary className="billing-heading">
                        <span>{c.aiUsage}</span>
                        <strong>
                          {billingSummary.known > 0
                            ? `${c.reportedCost} ${billingSummary.amount}`
                            : c.unknownCost}
                        </strong>
                      </summary>
                      <div className="billing-meta">
                        {billingSummary.known} {c.knownCalls} · {billingSummary.unknown} {c.unknownCalls} · {billingSummary.values.length} {c.usageCalls}
                      </div>
                      <ul className="billing-list">
                        {billingSummary.values.map((record, index) => (
                          <li key={`${record.call ?? index}-${record.generationId || "call"}`}>
                            <span>{lang === "zh" ? `第 ${record.call ?? index + 1} 次调用` : `Call ${record.call ?? index + 1}`}</span>
                            <strong>{record.costUsd ? `$${record.costUsd}` : c.unknownCost}</strong>
                            {record.generationId && <code>{record.generationId}</code>}
                          </li>
                        ))}
                      </ul>
                    </details>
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
                  {canEditOriginalRequest(current, busy) && (
                    <button
                      type="button"
                      className="repeat-task-button"
                      data-testid="edit-original-request"
                      onClick={() => {
                        if (busy) return;
                        if (prompt.trim()) {
                          setSavedDrafts((old) => [
                            { prompt, skill, repeatOf, intent, workspace },
                            ...old,
                          ]);
                          drafts.current.delete(draftKey);
                        }
                        keepProjectDraft(current.workspace);
                        setPrompt(current.prompt);
                        setIntent("work");
                        setSkill(current.skill || "");
                        setRepeatOf("");
                        setWorkspace(current.workspace);
                        setSelected(null);
                        setActivePanel("workspace");
                        setDrawer(false);
                        setFile("");
                        setWorkspaceFile(false);
                        setSuggestions(null);
                        setAIEngaged(true);
                        requestAnimationFrame(() => input.current?.focus());
                      }}
                    >
                      {lang === "zh" ? "编辑原请求" : "Edit original request"}
                    </button>
                  )}
                  {current.changes.length > 0 && (
                    <div className="change-strip">
                      <span>
                        <FileText size={14} />
                        {current.changes.length} {c.changes}
                      </span>
                      <div className="all-results">
                        {current.changes.map((change) => (
                          <button
                            key={change.path}
                            title={change.path}
                            disabled={change.kind==="deleted" || current.status==="rejected"}
                            onClick={() => showFile(change.path, current.status!=="applied")}
                          >
                            <i className={`change-dot ${change.kind}`} />
                            {change.kind==="deleted" ? (lang==="zh"?"删除 · ":"Delete · "):""}{change.path}
                          </button>
                        ))}
                      </div>
                      {current.status === "done" ? (
                        <div className="review-actions">
                          <button
                            className="apply-button"
                            data-testid="apply-changes"
                            onClick={async () => {
                              try {
                                await api.apply(current.id);
                                await loadState();
                              } catch (e) {
                                setError(e instanceof Error ? e.message : "Apply failed");
                              }
                            }}
                          >
                            <Check size={14} />{c.apply}
                          </button>
                          <button
                            className="reject-button"
                            data-testid="reject-changes"
                            onClick={async () => {
                              try {
                                await api.reject(current.id);
                                await loadState();
                              } catch (e) {
                                setError(e instanceof Error ? e.message : "Reject failed");
                              }
                            }}
                          >
                            <X size={14} />{c.reject}
                          </button>
                        </div>
                      ) : current.status === "applied" ? (
                        <span className="review-result"><Check size={14} />{c.applied}</span>
                      ) : current.status === "rejected" ? (
                        <span className="review-result rejected"><X size={14} />{c.rejected}</span>
                      ) : null}
                    </div>
                  )}
                </div>
                <div ref={endRef} />
              </div>
            </div>
          )}
        </section>
        <div className="composer-dock" ref={dock} onFocus={() => setAIEngaged(true)}
          data-idle-document={nativeDocument && !busy && !uploads && (!current || isTerminal(current.status)) ? "" : undefined}
          style={activePanel === "brain" && !busy && !uploads && (!current || isTerminal(current.status))
            ? { display: "none" } : undefined}>
          <div className="dock-extras">
            {current && !isTerminal(current.status) && <ApprovalPrompt task={current.id} io={io} zh={lang === "zh"}/>}
              {state.local && !asking && !nativeDocument && activePanel === "workspace" && (
                <div className="workspace-local">
                  {activeFolder && (
                    <>
                      <button
                        title={activeFolder.path || activeFolder.name}
                        disabled={busy}
                        onClick={() => {
                          setFileQuery("");
                          setDrawer(true);
                        }}
                      >
                        {lang === "zh" ? "浏览文件 · " : "Files · "}
                        {activeFolder.name || activeFolder.path}
                      </button>
                      <WorkspaceHistory
                        key={workspace}
                        taskId={current?.id}
                        workspace={workspace}
                        name={activeFolder.path || activeFolder.name}
                        zh={lang === "zh"}
                        blocked={busy || !!running || previewDirty || nativeDirty || !!uploads}
                        onRestore={() => {
                          setFile("");
                          setWorkspaceFile(false);
                          setPreviewTask(undefined);
                          setFileQuery("");
                          setDrawer(false);
                          void api
                            .files(workspace)
                            .then((data) => setFiles(data.files || []))
                            .catch((e) => setError(String(e)));
                        }}
                      />
                      {!asking && accessLoaded &&
                        !repeatOf &&
                        (accessMode === "ask" ? (
                          <label title={lang === "zh" ? "本次自动写回新增和修改的文件" : "Write new and edited files back for this task"}>
                            <input
                              type="checkbox"
                              aria-label={lang === "zh" ? "本次自动写回新增和修改的文件" : "Write new and edited files back for this task"}
                              checked={writeFolder === workspace}
                              disabled={busy || !!running}
                              onChange={(e) => setWriteFolder(e.target.checked ? workspace : "")}
                            />
                            {lang === "zh" ? "本次写回" : "Write back"}
                          </label>
                        ) : (
                          <span>
                            {accessMode === "full"
                              ? lang === "zh"
                                ? "全自动写回，含删除"
                                : "Auto-write including deletions"
                              : lang === "zh"
                                ? "自动写回新增和修改"
                                : "Auto-write new and edited files"}
                          </span>
                        ))}
                    </>
                  )}
                </div>
              )}

            {needTab && !asking && !repeatOf && <div className="native-tools native-tools-row" role="status">
              <strong>{lang==="zh"?"草稿已保留。请先登录网站，选择 Chrome 标签页后再发送。":"Draft saved. Sign in and select a Chrome tab before sending."}</strong>
              <button type="button" disabled={busy} onClick={()=>{requireTab(false);void submit(true)}}>{lang==="zh"?"不使用浏览器继续":"Continue without browser"}</button>
            </div>}
            {!asking && !repeatOf && targetPicker}
            {isTaskHome && modePicker}
          </div>
          {!isTaskHome && modePicker}
          {skillInstallInline && <section className="chat-skill-install" data-testid="chat-skill-install" aria-live="polite">
            {skillInstallBusy && <p role="status">{lang === "zh" ? "正在读取技能信息…" : "Reading Skill details…"}</p>}
            {skillInstallNotice && <p role="status">{skillInstallNotice}</p>}
            {skillInstallError && <p role="alert">{skillInstallError}</p>}
            {skillInstallPreview?.source === "link" && <>
              <strong>{skillInstallPreview.name}</strong>
              {skillInstallPreview.repository && <span>{`GitHub: ${skillInstallPreview.repository}${skillInstallPreview.skillPath ? `/${skillInstallPreview.skillPath}` : ""}`}</span>}
              {skillInstallPreview.commit && <small>{lang === "zh" ? `固定提交：${skillInstallPreview.commit}` : `Pinned commit: ${skillInstallPreview.commit}`}</small>}
              <span>{lang === "zh" ? `来源文件夹：${skillInstallPreview.sourceName}` : `Source folder: ${skillInstallPreview.sourceName}`}</span>
              {skillInstallPreview.description && <span>{skillInstallPreview.description}</span>}
              <small>{lang === "zh" ? `${skillInstallPreview.fileCount} 个文件 · ${(skillInstallPreview.totalBytes / 1024).toFixed(1)} KiB` : `${skillInstallPreview.fileCount} ${skillInstallPreview.fileCount === 1 ? "file" : "files"} · ${(skillInstallPreview.totalBytes / 1024).toFixed(1)} KiB`}</small>
              <p>{lang === "zh" ? "确认后只复制到本机技能目录，不会运行其中的代码。" : "Confirming copies these files to this PC’s Skill folder. Nothing in the folder is run."}</p>
              <div className="skill-install-actions">
                <button type="button" className="secondary-button" data-testid="chat-cancel-skill-install" disabled={skillInstallBusy} onClick={async () => {
                  const preview = skillInstallPreview;
                  if (!preview || skillInstallBusy) return;
                  setSkillInstallBusy(true);
                  try {
                    await api.cancelSkillPreview(preview.previewId);
                    setSkillInstallPreview(undefined);
                    setSkillInstallInline(false);
                    setSkillInstallNotice("");
                  } catch {
                    setSkillInstallError(lang === "zh" ? "取消审核失败。请重试，或等待临时审核过期。" : "Could not cancel this review. Try again or let it expire.");
                  } finally { setSkillInstallBusy(false); }
                }}>{lang === "zh" ? "取消" : "Cancel"}</button>
                <button type="button" className="primary-button" data-testid="chat-confirm-skill-install" disabled={skillInstallBusy} onClick={async () => {
                  const preview = skillInstallPreview;
                  if (!preview || skillInstallBusy) return;
                  setSkillInstallBusy(true);
                  setSkillInstallError("");
                  try {
                    const imported = await api.importSkill(preview.previewId);
                    await loadState();
                    setSkillInstallPreview(undefined);
                    setSkillInstallNotice(lang === "zh" ? `已安装技能「${imported.name || preview.name}」，并已启用。` : `Installed “${imported.name || preview.name}” and enabled it.`);
                    setSkillLinkAwaiting(false);
                  } catch (cause) {
                    const message = cause instanceof Error ? cause.message : "";
                    setSkillInstallError(/expired/i.test(message)
                      ? (lang === "zh" ? "确认已过期，请重新发送链接预览。" : "Confirmation expired. Send the link again to review it.")
                      : /changed after review/i.test(message)
                        ? (lang === "zh" ? "技能内容已变化，请重新发送链接预览。" : "Skill contents changed. Send the link again to review it.")
                        : (lang === "zh" ? "安装未完成。请重新发送链接并审核后重试。" : "Installation did not finish. Send the link again and retry."));
                  } finally { setSkillInstallBusy(false); }
                }}>{lang === "zh" ? "确认安装" : "Confirm install"}</button>
              </div>
            </>}
            {skillLinkAwaiting && <button type="button" className="secondary-button" data-testid="cancel-skill-link-wait" onClick={() => {
              setSkillLinkAwaiting(false);
              setSkillInstallInline(false);
              setSkillInstallNotice("");
            }}>{lang === "zh" ? "取消" : "Cancel"}</button>}
          </section>}
          <Composer asking={asking}
            c={c} workspace={workspace} workspaces={state.workspaces}
            onWorkspace={changeWorkspace} prompt={prompt} setPrompt={handleType}
            onSubmit={()=>submit()} uploading={uploads > 0} busy={busy} state={state}
            suggestions={suggestions} insertSuggestion={insertSuggestion} files={files}
            input={input} fileInput={fileInput} addFile={addFile} skill={skill}
            setSuggestions={setSuggestions} onAddWorkspace={() => void addWorkspace()}
            modelLabel={(state.settings?.ready ?? state.ready)
              ? serviceText(providerConfig.model || providerConfig.provider) || (lang === "zh" ? "配置 AI 服务" : "Set up AI")
              : (lang === "zh" ? "配置 AI 服务" : "Set up AI")}
            onModel={() => void openSettings("model")}
            access={accessMode} accessLoaded={accessLoaded} onAccess={() => void openSettings()}
            onStop={current && !isTerminal(current.status) ? async () => {
              try { await api.cancel(current.id); await loadState(); }
              catch (e) { setError(e instanceof Error ? e.message : "Unable to stop task"); }
            } : undefined}
          />
        </div>
      </main>
      {drawer && (
        <aside style={activePanel === "brain" ? {display:"none"} : undefined}
          className={`artifact-drawer ${file ? "preview-open" : ""} ${drawerExpanded ? "expanded" : ""} ${
            file && !busy && (!current || isTerminal(current.status)) && activePanel === "workspace" ? "reading-file" : ""
          }`}
        >
          <div className="drawer-head">
            <button type="button" className="files-back" onClick={file ? returnToFileList : closeDrawer}>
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
              className="icon-button drawer-expand"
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
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
                onKeyDown={e => { if (e.key === "Escape") {
                  e.stopPropagation();
                  if (fileQuery) setFileQuery("");
                  else closeDrawer();
                } }}
                placeholder={lang === "zh" ? "筛选文件…" : "Filter files…"}
                aria-label={lang === "zh" ? "筛选文件" : "Filter files"}
              />
            </label>
            {fileQuery && drawerFiles.length + drawerChanges.length > 0 && (
              <button type="button" aria-label={lang === "zh" ? "清除筛选" : "Clear filter"}
                onClick={e => {
                  e.currentTarget.parentElement?.querySelector("input")?.focus();
                  setFileQuery("");
                }}><X size={15} /></button>
            )}
            <button onClick={() => drawerInput.current?.click()} title={c.attach}>
              <Plus size={15} />
            </button>
          </div>
          <div className="drawer-file-list">
          {drawerChanges.length ? (
            <>
              <div className="drawer-section-label">
                {lang==="zh"?"任务改动 · 只读快照":"TASK CHANGES · READ-ONLY"}
              </div>
              {drawerChanges.map((x) => (
                <button
                  key={x.path}
                  title={x.path}
                  aria-current={!workspaceFile && file === x.path ? "true" : undefined}
                  className={`file-row ${!workspaceFile && file === x.path ? "active" : ""}`}
                  data-file-path={x.path} data-workspace-file="false" data-testid="workspace-file-row"
                  onClick={() => showFile(x.path, true)}
                >
                  <FileText size={15} />
                  <span>{x.path}</span>
                  <i className={`change-dot ${x.kind}`} />
                </button>
              ))}
            </>
          ) : null}
          <div className="drawer-section-label">{lang==="zh"?"工作文件夹 · 当前文件":"WORK FOLDER · CURRENT FILES"}</div>
          {drawerFiles.map((path) => (
            <button
              key={path}
              title={path}
              aria-current={workspaceFile && file === path ? "true" : undefined}
              className={`file-row ${workspaceFile && file === path ? "active" : ""}`}
              data-file-path={path} data-workspace-file="true" data-testid="workspace-file-row"
              onClick={() => showFile(path, false)}
            >
              <FileText size={15} />
              <span>{path}</span>
            </button>
          ))}
          {!drawerFiles.length && !drawerChanges.length && (
            <div className="drawer-empty">
              <FolderOpen size={20} />
              {query ? (lang === "zh" ? "没有匹配的文件" : "No matching files") : c.noFiles}
              {query && <button className="secondary-button" onClick={() => setFileQuery("")}>
                {lang === "zh" ? "清除筛选" : "Clear filter"}
              </button>}
            </div>
          )}
          </div>
          {file && (
            <div className="viewer-shell">
              <Suspense
                fallback={<div className="viewer-loading">{c.loading}</div>}
              >
                <FileViewer
                  key={JSON.stringify([workspace, file, workspaceFile, previewTask])}
                  onDirtyChange={setPreviewDirty}
                  debugMCP={Boolean(state?.debugMCP && state?.debugMCPWorkspace === workspace)}
                  workspace={workspace}
                  path={file}
                  task={workspaceFile ? undefined : previewTask}
                  onClose={() => {
                    setFile("");
                    setWorkspaceFile(false);
                  }}
                  onSaved={(path, useWorkspaceFile = false) => {
                    setFile(path);
                    setWorkspaceFile(useWorkspaceFile);
                    setFiles((old) =>
                      old.includes(path) ? old : [...old, path],
                    );
                    if (useWorkspaceFile) {
                      void api
                        .files(workspace)
                        .then((result) => setFiles(result.files || []))
                        .catch(() => {});
                    }
                  }}
                />
              </Suspense>
            </div>
          )}
          <input
            ref={drawerInput}
            hidden
            type="file"
            onChange={(e) => {
              void addFile(e.target.files?.[0]);
              e.currentTarget.value = "";
            }}
          />
        </aside>
      )}
      {modal === "search" && (
        <WorkspaceSearch
          tasks={tasks} files={files} label={taskLabel} lang={lang}
          placeholder={c.searchPlaceholder} recents={c.recents} fileHeading={c.files}
          close={() => setModal(null)}
          openTask={activateTask}
          openFile={path => showFile(path, !!current &&
            (current.status === "done" || current.status === "applied" || current.status === "rejected"))}
        />
      )}
      {modal==="recipes" && <ModalShell debugName="skills" title={lang==="zh"?"我的技能":"My skills"} close={()=>setModal(null)}>
        <div className="recipe-install-entry">
          <button type="button" className="secondary-button" data-testid="install-skill-from-my-skills" onClick={() => {
            setSkillsReturnToSettings(false);
            setSkillsReturnToRecipes(true);
            setSkillInstallError("");
            setSkillInstallNotice("");
            setSkillInstallPreview(undefined);
            setModal("skills");
          }}>
            <Plus size={15} />{lang === "zh" ? "安装技能" : "Install skill"}
          </button>
          <small>{lang === "zh" ? "保存的任务步骤" : "Saved task steps"}</small>
        </div>
        <Recipes requested={requestedRecipe} workspace={workspace} source={recipeSource} folders={state.workspaces} zh={lang==="zh"}
          schedule={r=>{setScheduledRecipe(r);setModal("schedules")}}
          useDraft={(folder,text)=>{
            if(busy || !leaveDocument())return;
            if(!selected) keepProjectDraft(workspace);
            if(selected || folder!==workspace) keepProjectDraft(folder);
            setWorkspace(folder);setSelected(null);setActivePanel("workspace");setDrawer(false);
            setIntent("work");setSkill("");setRepeatOf("");setWriteFolder("");io.select({});
            setPrompt(text);setAIEngaged(true);setModal(null);setSidebarOpen(false);
            requestAnimationFrame(()=>input.current?.focus());
          }}/>
      </ModalShell>}
      {modal==="schedules" && <ModalShell debugName="schedules" title={lang==="zh"?"定时任务":"Schedules"} close={()=>setModal(null)}>
        <ScheduledTasks recipe={scheduledRecipe} lang={lang} onClose={()=>setModal(null)} folders={state.workspaces} initialWorkspace={workspace}
          openTask={async id=>{
            const latest=await loadState();
            const task=latest?.tasks.find(t=>t.id===id);
            if(task && activateTask(task)) setModal(null);
            if(!task) window.alert(lang==="zh"?"找不到这次运行的任务。":"Task unavailable.");
          }}/>
      </ModalShell>}
      {modal === "settings" && (
        <ModalShell debugName="settings" title={settingsEntry === "general" ? c.settingsTitle : lang === "zh" ? "AI 服务设置" : "AI service settings"} close={() => setModal(null)}>
          <SettingsLayout general={settingsEntry === "general"}>
          {settingsEntry === "submit" && <div className="setup-return" role="status">
            <p>{(state.settings?.ready ?? state.ready)
              ? (lang === "zh" ? "服务已就绪。返回草稿后即可发送。" : "Your service is ready. Return to your draft to send it.")
              : (lang === "zh" ? "任务尚未发送。请先配置 AI 服务。草稿已保留，你仍可打开和编辑文件。" : "Your task hasn’t been sent. Set up an AI service to run it. Your draft is still here, and you can open and edit files without AI.")}</p>
            <button className="secondary-button" data-testid="return-to-draft" onClick={() => setModal(null)}>
              {lang === "zh" ? "返回草稿" : "Return to draft"}
            </button>
          </div>}
          {settingsEntry === "general" && <>
          <div className="settings-group language-group" data-section="general" tabIndex={-1}>
            <h3>{c.general}</h3>
            <div className="settings-label">
              <span id="language-label">{c.language}</span>
              <small>{c.languageHint}</small>
            </div>
            <div className="segmented" role="group" aria-labelledby="language-label">
              {(["en", "zh"] as const).map((value) => (
                <button key={value} data-testid={`language-${value}`}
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
            <div className="settings-label">
              <span>{c.appearance}</span>
            </div>
            <div className="segmented" role="group" aria-label={c.appearance}>
              <button
                aria-pressed={theme === "light"}
                className={theme === "light" ? "selected" : ""}
                onClick={() => setTheme("light")}
              >
                <Sun size={15} />
                {c.light}
              </button>
              <button
                aria-pressed={theme === "dark"}
                className={theme === "dark" ? "selected" : ""}
                onClick={() => setTheme("dark")}
              >
                <Moon size={15} />
                {c.dark}
              </button>
            </div>
          </div>
          <div className="settings-group" data-section="agent" tabIndex={-1}>
            <h3>{lang === "zh" ? "代理与权限" : "Agent & access"}</h3>
            <div className="settings-label"><span>{lang === "zh" ? "代理引擎" : "Agent engine"}</span></div>
            <div className="segmented" role="group" aria-label={lang === "zh" ? "代理引擎" : "Agent engine"}>
              {allowedEngines.includes("claude") && <button data-testid="engine-claude" aria-pressed={engine === "claude"} className={engine === "claude" ? "selected" : ""} onClick={() => setEngine("claude")}>Claude Code</button>}
              {allowedEngines.includes("codex") && <button data-testid="engine-codex" aria-pressed={engine === "codex"} className={engine === "codex" ? "selected" : ""} onClick={() => setEngine("codex")}>Codex</button>}
            </div>
          </div>
          <div className="settings-group settings-tools" data-section="agent" tabIndex={-1}>
            <div className="settings-label"><span>{lang === "zh" ? "工作区工具" : "Workspace tools"}</span></div>
            <button className="secondary-button" data-testid="manage-skills" onClick={() => { setSkillsReturnToSettings(true); setSkillsReturnToRecipes(false); setSkillInstallError(""); setSkillInstallNotice(""); setSkillInstallPreview(undefined); setModal("skills"); }}>
              <Sparkles size={15} />{lang === "zh" ? `管理技能 (${state.skills.filter((s) => s.enabled).length})` : `Manage skills (${state.skills.filter((s) => s.enabled).length})`}
            </button>
            <button className="secondary-button" data-testid="manage-memory" onClick={() => { memoryFromSettings.current = true; returnFocus.current = null; setModal(null); setActivePanel("brain"); }}>
              <Brain size={15} />{lang === "zh" ? "管理记忆" : "Manage memory"}
            </button>
          </div>
          <div className="settings-group access-mode-group" data-section="agent" tabIndex={-1}>
            <div className="settings-label">
              <span>{c.accessMode}</span>
              {accessSaving && <small>{c.loading}</small>}
            </div>
            <select
              className="access-mode-select"
              aria-label={c.accessMode}
              value={accessMode}
              disabled={accessSaving || !accessLoaded}
              onChange={(event) =>
                void changeAccessMode(event.target.value as AccessMode)
              }
            >
              <option value="ask">{c.askMode}</option>
              <option value="auto">{c.autoMode}</option>
              <option value="full">{c.fullMode}</option>
            </select>
            <p className={`access-mode-description ${accessMode}`}>
              {c[`${accessMode}Description`]}
            </p>
          </div>
          {voice.available && <div className="settings-group voice-draft-settings">
            <label className="voice-draft-toggle"><input type="checkbox" checked={voice.enabled} onChange={voice.toggle}/>{" "}
              {lang==="zh"?"全局语音草稿":"Global voice draft"}</label>
            <label className="voice-shortcut-row"><span className="voice-shortcut-label">{lang==="zh"?"快捷键（关闭后可更改）":"Shortcut (disable to change)"}</span>
              <select className="voice-shortcut-select" disabled={voice.enabled} value={voice.shortcut} onChange={e=>voice.choose(e.target.value)}>
                <option value="space">Ctrl + Alt + {lang==="zh"?"空格":"Space"}</option>
                <option value="v">Ctrl + Alt + V</option>
              </select>
            </label>
            <small>{lang==="zh"?"仅按快捷键时启动 Windows 在线听写。":"Starts Windows online dictation only when invoked."}</small>
            {voice.failed && <p role="alert">{lang==="zh"?"快捷键注册失败，请检查是否被占用。":"Shortcut registration failed. Check for conflicts."}</p>}
          </div>}
          <Capabilities io={io} zh={lang === "zh"}/>
          </>}
          <div className="settings-group provider-settings-group" data-section="service" tabIndex={-1}>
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
              onTest={testProviderSettings}
              onClear={clearProviderSettings}
            />
          </div>
          <div className="settings-footer">
            <ShieldCheck size={15} />
            {c.localOnly}
          </div>
          </SettingsLayout>
        </ModalShell>
      )}
      {modal === "skills" && (
        <ModalShell debugName="skills" title={c.skills} close={async () => {
          const pendingPreview = skillInstallPreview;
          if (pendingPreview?.source === "link") {
            setSkillInstallBusy(true);
            try { await api.cancelSkillPreview(pendingPreview.previewId); }
            catch { setSkillInstallBusy(false); setSkillInstallError(lang === "zh" ? "取消审核失败。请重试，或等待临时审核过期。" : "Could not cancel this review. Try again or let the temporary review expire."); return; }
            setSkillInstallBusy(false);
          }
          setSkillInstallPreview(undefined);
          setSkillInstallError("");
          setSkillInstallNotice("");
          setModal(skillsReturnToSettings ? "settings" : skillsReturnToRecipes ? "recipes" : null);
          setSkillsReturnToSettings(false);
          setSkillsReturnToRecipes(false);
          if (!skillsReturnToSettings && !skillsReturnToRecipes) requestAnimationFrame(() => input.current?.focus());
        }}>
          <div className="skill-manager" data-debug-skill-preview={skillInstallPreview ? "open" : "closed"}>
            <div className="skill-install-tabs" role="group" aria-label={lang === "zh" ? "技能来源" : "Skill source"}>
              <button type="button" className={skillInstallSource === "link" ? "selected" : ""} aria-pressed={skillInstallSource === "link"} onClick={() => { setSkillInstallSource("link"); setSkillInstallError(""); }}>{lang === "zh" ? "从链接安装" : "Install from link"}</button>
              <button type="button" className={skillInstallSource === "folder" ? "selected" : ""} aria-pressed={skillInstallSource === "folder"} onClick={() => { setSkillInstallSource("folder"); setSkillInstallError(""); }}>{lang === "zh" ? "选择本地文件夹" : "Choose local folder"}</button>
            </div>
            {skillInstallSource === "link" && !skillInstallPreview && <div className="skill-install-link-entry">
              <label htmlFor="skill-install-link">{lang === "zh" ? "GitHub 技能链接" : "GitHub Skill link"}</label>
              <input id="skill-install-link" data-testid="skill-install-link" type="url" value={skillInstallLinkValue} onChange={event => setSkillInstallLinkValue(event.target.value)} placeholder="https://github.com/owner/repo/tree/main/skill" />
              <button type="button" className="secondary-button" data-testid="preview-skill-link" disabled={skillInstallBusy} onClick={async () => {
                if (skillInstallBusy) return;
                setSkillInstallBusy(true); setSkillInstallError(""); setSkillInstallPreview(undefined);
                try {
                  const result = await api.inspectSkillLink(skillInstallLinkValue);
                  if (!result.previewId || !result.name) throw new Error("Unsupported Skill link.");
                  setSkillInstallPreview({ name: result.name, sourceName: result.sourceName || result.name, description: result.description || "", fileCount: result.fileCount || 0, totalBytes: result.totalBytes || 0, previewId: result.previewId, repository: result.repository, skillPath: result.skillPath, commit: result.commit, source: "link" });
                } catch {
                  setSkillInstallError(lang === "zh" ? "此链接不受支持，或无法读取公开 GitHub 技能。请检查链接，或选择本地文件夹。" : "This link is unsupported or the public GitHub Skill could not be read. Check it or choose a local folder.");
                } finally { setSkillInstallBusy(false); }
              }}>{lang === "zh" ? "预览技能" : "Preview Skill"}</button>
            </div>}
            {skillInstallSource === "folder" && <div className="skill-install-entry">
              <button
                type="button"
                className="secondary-button import-skill"
                data-testid="install-skill"
                disabled={skillInstallBusy}
                onClick={async () => {
                  if (skillInstallBusy) return;
                  setSkillInstallBusy(true);
                  setSkillInstallError("");
                  setSkillInstallPreview(undefined);
                  try {
                    const result = await api.inspectSkill();
                    if (result.cancelled) return;
                    if (!result.previewId || !result.name) throw new Error("The selected folder could not be reviewed. Choose a folder containing SKILL.md.");
                    setSkillInstallPreview({
                      name: result.name,
                      sourceName: result.sourceName || result.name,
                      description: result.description || "",
                      fileCount: result.fileCount || 0,
                      totalBytes: result.totalBytes || 0,
                      previewId: result.previewId,
                    });
                  } catch (cause) {
                    const message = cause instanceof Error ? cause.message : "";
                    setSkillInstallError(/already exists/i.test(message)
                      ? (lang === "zh" ? "该技能已存在，请选择其他文件夹。" : "This skill already exists. Choose another folder.")
                      : /built in/i.test(message)
                        ? (lang === "zh" ? "此名称属于内置技能，请选择其他技能文件夹。" : "That name belongs to a built-in skill. Choose another folder.")
                        : /SKILL\.md|description|frontmatter|invalid skill/i.test(message)
                          ? (lang === "zh" ? "技能文件夹无效。请选择包含有效 SKILL.md 的文件夹。" : "Invalid skill folder. Choose a folder containing a valid SKILL.md.")
                          : (lang === "zh" ? "无法读取所选技能文件夹。请重试，或选择包含 SKILL.md 的文件夹。" : "Could not read that skill folder. Try again or choose a folder containing SKILL.md."));
                  } finally {
                    setSkillInstallBusy(false);
                  }
                }}
              >
                <Plus size={15} />{lang === "zh" ? "安装技能" : "Install skill"}
              </button>
              <span>{lang === "zh" ? "选择含 SKILL.md 的文件夹" : "Choose a folder containing SKILL.md"}</span>
            </div>}
            {skillInstallError && <p className="skill-install-error" role="alert">{skillInstallError}</p>}
            {skillInstallNotice && <p className="skill-install-notice" data-testid="skill-install-notice" role="status">{skillInstallNotice}</p>}
            {skillInstallPreview && <section className="skill-install-review" aria-label={lang === "zh" ? "技能安装确认" : "Skill install review"}>
              <strong>{skillInstallPreview.name}</strong>
              {skillInstallPreview.repository && <span>{`GitHub: ${skillInstallPreview.repository}${skillInstallPreview.skillPath ? `/${skillInstallPreview.skillPath}` : ""}`}</span>}
              {skillInstallPreview.commit && <small>{lang === "zh" ? `固定提交：${skillInstallPreview.commit}` : `Pinned commit: ${skillInstallPreview.commit}`}</small>}
              <span>{lang === "zh" ? `来源文件夹：${skillInstallPreview.sourceName}` : `Source folder: ${skillInstallPreview.sourceName}`}</span>
              <span>{skillInstallPreview.description}</span>
              <small>{lang === "zh" ? `${skillInstallPreview.fileCount} 个文件 · ${(skillInstallPreview.totalBytes / 1024).toFixed(1)} KiB` : `${skillInstallPreview.fileCount} ${skillInstallPreview.fileCount === 1 ? "file" : "files"} · ${(skillInstallPreview.totalBytes / 1024).toFixed(1)} KiB`}</small>
              <p>{lang === "zh" ? "确认后只复制到本机技能目录，不会运行其中的代码。" : "Confirming copies these files to this PC’s skill folder. Nothing in the folder is run."}</p>
              <div className="skill-install-actions">
                <button type="button" className="secondary-button" data-testid="cancel-install-skill" disabled={skillInstallBusy} onClick={async () => {
                  if (skillInstallBusy) return;
                  if (skillInstallPreview.fixture && state?.debugMCP && state.debugMCPWorkspace) {
                    try { await api.debugMcpSkillFixtureCancel(state.debugMCPWorkspace, skillInstallPreview.previewId); }
                    catch { setSkillInstallError(lang === "zh" ? "取消审核失败，请重新打开技能管理器。" : "Could not cancel this review. Reopen Skills and try again."); return; }
                  } else if (skillInstallPreview.source === "link") {
                    try { await api.cancelSkillPreview(skillInstallPreview.previewId); }
                    catch { setSkillInstallError(lang === "zh" ? "取消审核失败。请重试，或等待临时审核过期。" : "Could not cancel this review. Try again or let the temporary review expire."); return; }
                  }
                  setSkillInstallPreview(undefined);
                }}>{lang === "zh" ? "取消" : "Cancel"}</button>
                <button type="button" className="primary-button" data-testid="confirm-install-skill" disabled={skillInstallBusy} onClick={async () => {
                  if (skillInstallBusy) return;
                  setSkillInstallBusy(true);
                  setSkillInstallError("");
                  try {
                    const imported = await api.importSkill(skillInstallPreview.previewId);
                    await loadState();
                    const importedName = imported.name || skillInstallPreview.name;
                    setSkillInstallPreview(undefined);
                    if (!skillsReturnToSettings) {
                      setPrompt("");
                    }
                    setSkillInstallNotice(lang === "zh" ? `已安装技能「${importedName}」，并已启用。` : `Installed “${importedName}” and enabled it.`);
                  } catch (cause) {
                    const message = cause instanceof Error ? cause.message : "";
                    setSkillInstallError(/expired/i.test(message)
                      ? (lang === "zh" ? "确认已过期，请重新选择文件夹。" : "Confirmation expired. Choose the folder again.")
                      : /changed after review/i.test(message)
                        ? (lang === "zh" ? "文件夹内容已变化，请重新选择并确认。" : "Folder contents changed after review. Choose and review it again.")
                      : /already exists|built in/i.test(message)
                        ? (lang === "zh" ? (/built in/i.test(message) ? "此名称属于内置技能，请选择其他技能文件夹。" : "该技能已存在，请选择其他文件夹。") : (/built in/i.test(message) ? "That name belongs to a built-in skill. Choose another folder." : "This skill already exists. Choose another folder."))
                        : (lang === "zh" ? "安装未完成。请重新选择并审核文件夹后重试。" : "The skill was not installed. Select and review the folder again, then retry."));
                  } finally {
                    setSkillInstallBusy(false);
                  }
                }}>{lang === "zh" ? "确认安装" : "Confirm install"}</button>
              </div>
            </section>}
            {!skillInstallPreview && state.skills.map((s) => (
              <div className="skill-manage-row" key={s.name}>
                <div className="skill-icon">
                  <Sparkles size={15} />
                </div>
                <div className="skill-info">
                  <b>{s.name}</b>
                  <span>{s.description}</span>
                </div>
                <button
                  className={`toggle ${s.enabled ? "on" : ""}`}
                  aria-label={s.enabled ? c.enabled : c.disabled}
                  onClick={async () => {
                    try {
                      await api.toggleSkill(s.name, !s.enabled);
                      await loadState();
                    } catch (e) {
                      setError(
                        e instanceof Error
                          ? e.message
                          : "Unable to update skill",
                      );
                    }
                  }}
                >
                  <i />
                </button>
              </div>
            ))}
            {!state.skills.length && (
              <div className="drawer-empty">
                <Sparkles size={20} />
                {c.noFiles}
              </div>
            )}
          </div>
        </ModalShell>
      )}
    </div>
    </EditorLanguage.Provider>
  );
}

function Composer({
  asking, c,
  workspace,
  workspaces,
  onWorkspace,
  prompt,
  setPrompt,
  onSubmit,
  busy,
  state,
  suggestions,
  insertSuggestion,
  files,
  input,
  fileInput,
  addFile,
  skill,
  setSuggestions,
  uploading,
  modelLabel,
  onModel,
  onAddWorkspace,
  access, accessLoaded, onAccess, onStop,
}: {
  asking: boolean;
  c: typeof copy.en;
  workspace: string;
  workspaces: AppState["workspaces"];
  onWorkspace: (id: string) => void;
  prompt: string;
  setPrompt: (s: string) => void;
  onSubmit: () => void;
  busy: boolean;
  state: AppState;
  suggestions: "files" | "skills" | null;
  insertSuggestion: (v: string, k: "files" | "skills") => void;
  files: string[];
  input: React.RefObject<HTMLTextAreaElement>;
  fileInput: React.RefObject<HTMLInputElement>;
  addFile: (f?: File) => Promise<void>;
  skill: string;
  setSuggestions: (v: "files" | "skills" | null) => void;
  uploading: boolean;
  modelLabel?: string;
  onModel?: () => void;
  onAddWorkspace: () => void;
  access: AccessMode;
  accessLoaded: boolean;
  onAccess: () => void;
  onStop?: () => Promise<void>;
}) {
  const list =
    suggestions === "skills"
      ? state.skills.filter((s) => s.enabled)
      : state.workspaces.length
        ? files
        : [];
  const hasWorkspace = !!workspace;
  const [dragging, setDragging] = useState(false);
  const [adding, setAdding] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [voiceHint, setVoiceHint] = useState(false);
  const plus = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const zh = c === copy.zh;
  const hint = zh ? "Enter 发送 · Shift+Enter 换行" : "Enter to send · Shift+Enter for a new line";
  useEffect(() => {
    if (!adding) return;
    const dismiss = (e: Event) => {
      if (e.target instanceof Node && !menu.current?.contains(e.target)) setAdding(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setAdding(false); plus.current?.focus(); }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [adding]);
  useEffect(() => {
    if (!voiceHint) return;
    const timer = window.setTimeout(() => setVoiceHint(false), 8000);
    return () => window.clearTimeout(timer);
  }, [voiceHint]);
  return (
    <div className={`composer-card dock-card ${dragging ? "dragging" : ""}`}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDragOver={e => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(!busy);
          e.dataTransfer.dropEffect = busy ? "none" : "copy";
        }
      }}
      onDrop={e => {
        setDragging(false);
        if (!e.dataTransfer.files.length) return;
        e.stopPropagation();
        e.preventDefault();
        if (busy) return;
        for (const picked of Array.from(e.dataTransfer.files)) addFile(picked);
      }}>
      <div className="composer-input-wrap">
        <textarea
          ref={input}
          data-voice-draft=""
          rows={2}
          title={hint}
          aria-label={asking ? (zh?"输入问题…":"Ask a question…") : hasWorkspace ? c.placeholder : c.startHere}
          readOnly={busy}
          value={prompt}
          onChange={(e) => {setVoiceHint(false); setPrompt(e.target.value);}}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              if (!e.repeat && !onStop && !busy && !uploading && (asking || hasWorkspace) && prompt.trim()) onSubmit();
            }
            if (e.key === "Escape") setSuggestions(null);
          }}
          placeholder={asking ? (zh?"输入问题…":"Ask a question…") : hasWorkspace ? c.placeholder : c.startHere}
        />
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
                  <Sparkles size={14} />
                ) : (
                  <FileText size={14} />
                )}
                <span>{suggestions === "skills" ? item.name : item}</span>
                {suggestions === "skills" && <small>{item.description}</small>}
              </button>
            ))}
          </div>
        )}
      </div>
      {voiceHint && <div className="voice-hint" role="status">
        {zh ? "如果未出现听写工具栏，请按 Win + H。Windows 使用在线语音识别。请检查文字后再发送。" :
          "If voice typing doesn’t open, press Win + H. Windows uses online speech recognition. Review your draft before sending."}
      </div>}
      <div className="composer-toolbar">
        <div className="composer-left" style={asking ? {visibility:"hidden",width:0,overflow:"hidden"}:undefined}>
          <div className="add-control" ref={menu}>
            <button type="button" className="attach-button" ref={plus}
              aria-expanded={adding} aria-label={zh ? "附件和项目" : "Attachments and projects"}
              title={zh ? "附件和项目" : "Attachments and projects"} onClick={() => setAdding(!adding)}>
              <Plus size={21}/>
            </button>
            {adding && <div className="add-popover">
              {workspaces.length > 0 && <select className="workspace-select" value={workspace}
                onChange={e => {onWorkspace(e.target.value); setAdding(false);}} aria-label={c.workspace}>
                {workspaces.map(w => <option value={w.id} key={w.id}>{w.name}</option>)}
              </select>}
              <button onClick={() => {setAdding(false); onAddWorkspace();}}><FolderOpen size={16}/>{c.addFolder}</button>
              <button disabled={!hasWorkspace || busy} onClick={() => {setAdding(false); fileInput.current?.click();}}>
                <Paperclip size={16}/>{c.attach}
              </button>
              <small>{c.command}</small>
              <small>{hint}</small>
            </div>}
          </div>
          {!hasWorkspace ? <button className="access-link" onClick={onAddWorkspace}>{c.addFolder}</button> :
            <button className="access-link" data-testid="access-link" data-mode={access} onClick={onAccess} title={c.accessMode}>
              {!accessLoaded ? c.accessMode : access === "full" ? (zh ? "完全访问" : "Full access") :
                access === "auto" ? c.autoMode : (zh ? "操作前询问" : "Ask first")}
            </button>}
        </div>
        <div className="composer-right">
          {onModel && <button className="model-link" data-testid="model-link" title={modelLabel} onClick={onModel}>{modelLabel}</button>}
          <button className="voice-button" data-voice-type="" disabled={busy}
            aria-label={zh ? "Windows 语音输入" : "Windows voice typing"}
            title={zh ? "Windows 语音输入 (Win + H) · 在线识别" : "Windows voice typing (Win + H) · Online recognition"}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {input.current?.focus({preventScroll:true}); setVoiceHint(true);}}>
            <Mic size={19}/>
          </button>
          {onStop ? <button data-testid="composer-stop" className="send-button stop-button" title={c.stop} aria-label={c.stop}
            disabled={stopping} onClick={async () => {
              if (stopping) return;
              setStopping(true);
              try { await onStop(); } finally { setStopping(false); }
            }}><Square size={16} fill="currentColor" aria-hidden="true" /></button> :
            <button data-testid="composer-submit" className="send-button" aria-label={c.run} title={hint}
              disabled={!prompt.trim() || (!asking && !hasWorkspace) || busy || uploading} onClick={onSubmit}>
              {busy || uploading ? <LoaderCircle size={16} className="spin" /> : <ArrowUp size={23} aria-hidden="true" />}
            </button>}
        </div>
      </div>
      {(uploading || skill) && <small className="composer-status" role="status">
        {uploading ? (zh ? "正在添加附件…" : "Attaching files…") : skill}
      </small>}
      <input
        ref={fileInput}
        hidden
        type="file"
        onChange={(e) => {
          void addFile(e.target.files?.[0]);
          e.currentTarget.value = "";
        }}
      />
    </div>
  );
}
function WorkspaceSearch({ tasks, files, label, lang, placeholder, recents, fileHeading, close, openTask, openFile }: {
  tasks: Task[];
  files: string[];
  label: (task: Task) => string;
  lang: Lang;
  placeholder: string;
  recents: string;
  fileHeading: string;
  close: () => void;
  openTask: (task: Task) => boolean;
  openFile: (path: string) => boolean;
}) {
  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const query = text.trim().toLowerCase();
  const matches = tasks.filter(task => label(task).toLowerCase().includes(query) ||
    task.prompt.toLowerCase().includes(query)).slice(0, 8);
  const paths = files.filter(path => path.toLowerCase().includes(query)).slice(0, 8);
  const rows = [...matches, ...paths];
  const active = Math.min(cursor, rows.length - 1);
  const zh = lang === "zh";
  useLayoutEffect(() => {
    const panel = list.current;
    if (!panel) return;
    if (active <= 0) panel.scrollTop = 0;
    else panel.querySelector('[aria-selected="true"]')?.scrollIntoView({block: "nearest"});
  }, [active, query]);
  const choose = (item: Task | string) => {
    if (typeof item === "string" ? openFile(item) : openTask(item)) close();
  };
  return <ModalShell debugName="search" title={placeholder} close={close} search>
    <div className="search-modal-input">
      <Search size={19} aria-hidden="true" />
      <input autoFocus role="combobox" aria-label={placeholder} aria-expanded="true"
        aria-controls="workspace-matches" aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `match-${active}` : undefined}
        placeholder={placeholder} value={text}
        onChange={e => { setText(e.target.value); setCursor(0); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || !rows.length) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setCursor((active + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
          } else if (e.key === "Enter") {
            e.preventDefault();
            choose(rows[active]);
          }
        }} />
      <button type="button" onClick={close} aria-label={zh ? "关闭搜索" : "Close search"}>Esc</button>
    </div>
    <div ref={list} id="workspace-matches" role="listbox" aria-label={placeholder} className="search-matches">
      {rows.map((item, i) => {
        const isFile = typeof item === "string";
        const title = isFile ? item : item.prompt.trim().replace(/\s+/g, " ") || label(item);
        const heading = isFile ? fileHeading : query ? (zh ? "任务" : "Tasks") : recents;
        return <div role="presentation" key={isFile ? "file-" + item : "task-" + item.id}>
          {(i === 0 || i === matches.length) && <div className="modal-label" role="presentation">{heading}</div>}
          <button type="button" className="search-result" role="option" tabIndex={-1}
            id={`match-${i}`} aria-selected={i === active} title={title}
            onMouseDown={e => e.preventDefault()} onClick={() => choose(item)}>
            {isFile ? <FileText size={17}/> : <History size={17}/>}
            <span>{title}</span>
            {!isFile && <small>{new Date(item.created).toLocaleDateString(zh ? "zh-CN" : "en-US")}</small>}
          </button>
        </div>;
      })}
    </div>
    {!rows.length ? <div className="search-empty" role="status">
      <strong>{query ? (zh ? "没有匹配的任务或文件" : "No matching tasks or files") :
        (zh ? "还没有任务或文件" : "No tasks or files yet")}</strong>
      {query && <span>{zh ? "试试更短的关键词或文件名。" : "Try a shorter search or a file name."}</span>}
    </div> : <div className="search-keys" aria-hidden="true">
      <kbd>↑ ↓</kbd>{zh ? "选择" : "Navigate"}<kbd>Enter</kbd>{zh ? "打开" : "Open"}
    </div>}
  </ModalShell>;
}

function SettingsLayout({ general, children }: { general: boolean; children: React.ReactNode }) {
  const t = useEditorText();
  const pane = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState("general");
  const sections = [
    { id: "general", label: t("General", "常规"), Icon: Settings2 },
    { id: "agent", label: t("Agent & access", "代理与权限"), Icon: ShieldCheck },
    { id: "service", label: t("AI service", "AI 服务"), Icon: Sparkles },
  ];
  const jump = (id: string) => {
    const section = pane.current?.querySelector<HTMLElement>(`[data-section="${id}"]`);
    if (!section) return;
    section.scrollIntoView({ block: "start" });
    section.focus({ preventScroll: true });
  };
  return <div className="settings-layout">
    {general && <nav aria-label={t("Settings sections", "设置分区")}>
      {sections.map(({ id, label, Icon }) => <button key={id} type="button" data-settings-area={id} data-testid={`settings-area-${id}`}
        aria-current={active === id ? "location" : undefined} onClick={() => jump(id)}>
        <Icon size={16} aria-hidden="true"/>{label}
      </button>)}
    </nav>}
    <div className="settings-pane" ref={pane} onScroll={event => {
      if (!general) return;
      const host = event.currentTarget;
      const edge = host.getBoundingClientRect().top + 32;
      let current = "general";
      for (const group of host.querySelectorAll<HTMLElement>("[data-section]")) {
        if (group.getBoundingClientRect().top <= edge) current = group.dataset.section!;
      }
      setActive(host.scrollTop + host.clientHeight >= host.scrollHeight - 1 ? "service" : current);
    }}>{children}</div>
  </div>;
}

function ModalShell({
  debugName,
  title,
  close,
  children,
  search = false,
}: {
  debugName?: string;
  title: string;
  close: () => void;
  children: React.ReactNode;
  search?: boolean;
}) {
  const t = useEditorText();
  const card = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const dialog = card.current;
    const scrim = dialog?.parentElement;
    if (!dialog || !scrim?.parentElement) return;
    // Keep background controls out of keyboard and accessibility navigation.
    const background = Array.from(scrim.parentElement.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && el !== scrim && !el.inert,
    );
    background.forEach(el => { el.inert = true; });
    if (!dialog.contains(document.activeElement)) {
      dialog.querySelector<HTMLButtonElement>(".modal-head button")?.focus({preventScroll: true});
    }
    return () => background.forEach(el => { el.inert = false; });
  }, []);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [close]);
  return (
    <div
      className="modal-scrim"
      onMouseDown={(e) => e.target === e.currentTarget && close()}
    >
      <section ref={card} className={search ? "search-modal" : "modal-card"} role="dialog" data-debug-dialog={debugName} aria-modal="true" aria-label={title}
        onKeyDown={event => {
          if (event.key !== "Tab" || event.defaultPrevented) return;
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
            'button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]',
          )).filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") &&
            el.getClientRects().length && getComputedStyle(el).visibility === "visible");
          const first = controls[0], last = controls[controls.length - 1];
          if (first && document.activeElement === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          }
        }}>
        {!search && <header className="modal-head">
          <h2>{title}</h2>
          <button className="icon-button" onClick={close} aria-label={t("Close", "关闭")}>
            <X size={17} />
          </button>
        </header>}
        {children}
      </section>
    </div>
  );
}
export default App;
