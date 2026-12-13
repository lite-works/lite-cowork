import type { ArticleDocument } from "./MiniAppWindow";
import MiniApps from "./MiniApps";
import { EditorLanguage, initialLanguage, useEditorText, type Lang } from "./viewers/language";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Activity,
  AlignLeft,
  Maximize2,
  Minimize2,
  ArrowUpRight,
  Brain,
  Globe2,
  FilePlus2,
  LayoutGrid,
  Check,
  ChevronDown,
  ChevronRight,
  Command,
  ClipboardList,
  RefreshCw,
  FileText,
  Folder,
  FolderOpen,
  History,
  Languages,
  LoaderCircle,
  Menu,
  MessageSquarePlus,
  Moon,
  MoreHorizontal,
  Paperclip,
  PanelRightClose,
  Plus,
  Search,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  Sun,
  Wrench,
  X,
} from "lucide-react";
import { api, type MiniApp } from "./api";
import type { OrderReport } from "./word";
import SalesReport from "./SalesReport";
import "./start.css";
import type { AppState, EventItem, Task } from "./types";
const FileViewer = lazy(() =>
  import("./viewers/FileViewer").then((m) => ({ default: m.FileViewer })),
);
const ReplyRenderer = lazy(() =>
  import("./ReplyRenderer").then((m) => ({ default: m.ReplyRenderer })),
);
const BrainPanel = lazy(() =>
  import("./BrainPanel").then((m) => ({ default: m.BrainPanel })),
);
type Modal = "search" | "settings" | "skills" | "new-document" | null;
type MainPanel = "workspace" | "miniapps" | "brain" | "sales";
type AccessMode = "ask" | "auto" | "full";
const isTerminal = (status: Task["status"]) =>
  ["done", "error", "cancelled", "applied", "rejected"].includes(status);

const copy = {
  zh: {
    new: "新建任务",
    newDocument: "新建文档",
    documentName: "文件名",
    documentHint: "选择模板，或输入 .md、.txt 或 .docx 文件名。",
    createDocument: "创建文档",
    miniApps: "小程序",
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
    askAdmin: "请联系管理员配置 AI 服务。",
    checkConnection: "检查连接",
    checkOk: "连接正常",
    checkFailed: "连接检查失败",
    importEncrypted: "导入加密凭据",
    encryptedKey: "加密密钥",
    recoveryFile: "恢复文件 (.json)",
    password: "恢复密码（可选）",
    passwordHint: "留空使用较弱的默认密码；真实密钥请使用唯一密码。",
    saveKey: "导入密钥",
    keyImported: "凭据已导入",
    keyFormat: "格式：sk-bar-v1- 加 64 位小写十六进制字符。",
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
    miniApps: "Mini Apps",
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
    askAdmin: "Ask your administrator to configure the AI service.",
    checkConnection: "Check connection",
    checkOk: "Connection is healthy",
    checkFailed: "Connection check failed",
    importEncrypted: "Import encrypted credentials",
    encryptedKey: "Encrypted key",
    recoveryFile: "Recovery file (.json)",
    password: "Recovery password (optional)",
    passwordHint:
      "Leave blank for the weak default • use a unique password for real keys.",
    saveKey: "Import key",
    keyImported: "Credentials imported",
    keyFormat:
      "Format: sk-bar-v1- followed by 64 lowercase hexadecimal characters.",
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
function taskLabel(task: Task, lang: Lang) {
  if (task.report) return (lang === "zh" ? "销售周报 · " : "Sales report · ") + task.report.sourcePath;
  return (
    task.prompt.trim().replace(/\s+/g, " ").slice(0, 54) ||
    (task.engine === "claude" ? "Claude thread" : "Codex thread")
  );
}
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
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState("");
  const [token, setToken] = useState("");
  const [lang, setLang] = useState<Lang>(initialLanguage);
  const [theme, setTheme] = useState(
    () => localStorage.getItem("lile-theme") || "light",
  );
  const c = copy[lang];
  const serviceText = (message: string) => message.replace(/openrouter(?:\s*[·/]?\s*@preset\/auto)?|@preset\/auto|badlands/gi, lang === "zh" ? "AI 服务" : "AI service");
  const localizeError = (message: string) => lang === "zh" ? errorMessages.get(message) ?? serviceText(message) : serviceText(message);
  const [modal, setModal] = useState<Modal>(null);
  const [activePanel, setActivePanel] = useState<MainPanel>("workspace");
  const [article, setArticle] = useState<ArticleDocument | null>(null);
  const pendingDocument = useRef<{resolve:()=>void; reject:()=>void} | null>(null);
  const originPanel = useRef<MainPanel>("workspace");
  const openLibrary = () => {
    if (activePanel !== "miniapps") originPanel.current = activePanel;
    setMiniApp(undefined);
    setActivePanel("miniapps");
    setSidebarOpen(false);
  };
  const exitMiniApp = (action: "back" | "close") => {
    if (pendingDocument.current) return;
    setMiniApp(undefined);
    if (action === "close") setActivePanel(originPanel.current);
  };
  const openDocument = (doc: ArticleDocument) => new Promise<void>((resolve, reject) => {
    if (pendingDocument.current || modal) { reject(); return; }
    pendingDocument.current = {resolve, reject};
    setReport(null);
    setArticle(doc);
    setDestination(workspace);
    setDocumentName((doc.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").slice(0, 72).trim() || "Article") + ".docx");
    setDocumentError("");
    setModal("new-document");
  });
  const [miniApp, setMiniApp] = useState<MiniApp>();
  const immersive = activePanel === "miniapps" && !!miniApp;
  const [accessMode, setAccessMode] = useState<AccessMode>("ask");
  const [accessLoaded, setAccessLoaded] = useState(false);
  const [accessSaving, setAccessSaving] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [keyImportOpen, setKeyImportOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState("");
  const [prompt, setPrompt] = useState("");
  const [documentName, setDocumentName] = useState("");
  const [destination, setDestination] = useState("");
  const [template, setTemplate] = useState<"blank" | "memo">("blank");
  const [report, setReport] = useState<OrderReport | null>(null);
  const [repeatReportId, setRepeatReportId] = useState("");
  const [creatingDocument, setCreatingDocument] = useState(false);
  const [documentError, setDocumentError] = useState("");
  const [engine, setEngine] = useState<"claude" | "codex">(() =>
    localStorage.getItem("lile-engine") === "codex" ? "codex" : "claude",
  );
  const [skill, setSkill] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [events, setEvents] = useState<Record<string, EventItem[]>>({});
  const [files, setFiles] = useState<string[]>([]);
  const [file, setFile] = useState("");
  const [workspaceFile, setWorkspaceFile] = useState(false);
  const [search, setSearch] = useState("");
  const [showTools, setShowTools] = useState(false);
  const [suggestions, setSuggestions] = useState<"files" | "skills" | null>(
    null,
  );
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const recoveryInput = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [encryptedKey, setEncryptedKey] = useState("");
  const [recovery, setRecovery] = useState<Record<string, unknown> | null>(
    null,
  );
  const [recoveryName, setRecoveryName] = useState("");
  const [password, setPassword] = useState("");
  const [importing, setImporting] = useState(false);
  const [connectionState, setConnectionState] = useState<
    "idle" | "checking" | "ok" | "error"
  >("idle");
  const openReport = (incoming: OrderReport) => {
    setReport(incoming);
    setDestination(workspace);
    const store = incoming.store.replace(/[\\/:*?"<>|]/g, "-").slice(0, 64);
    setDocumentName(`Order-${store}-${incoming.date}.docx`);
    setDocumentError("");
    setModal("new-document");
  };
  const current = state?.tasks.find((t) => t.id === selected);
  const currentEvents = selected ? events[selected] || [] : [];
  const tools = currentEvents.filter((e) => e.type === "tool");
  const output = currentEvents
    .filter((e) => e.type === "text")
    .map((e) => e.text)
    .join("");

  const loadState = useCallback(async () => {
    try {
      const next = await api.state();
      setState(next);
      setAuthError("");
      setWorkspace((old) =>
        old && next.workspaces.some((w) => w.id === old)
          ? old
          : next.workspaces[0]?.id || "",
      );
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : "Unable to connect");
      setState(null);
    } finally {
      setLoading(false);
    }
  }, []);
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
      await loadState();
    };
    void bootstrap();
  }, [loadState]);
  useEffect(() => {
    if (!state) return;
    const id = window.setInterval(() => void loadState(), 5000);
    return () => clearInterval(id);
  }, [state, loadState]);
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
    if (!workspace) {
      setFiles([]);
      return;
    }
    let active = true;
    api
      .files(
        workspace,
        current && ["done", "applied", "rejected"].includes(current.status)
          ? current.id
          : undefined,
      )
      .then((r) => active && setFiles(r.files || []))
      .catch(() => active && setFiles([]));
    return () => {
      active = false;
    };
  }, [workspace, current?.id, current?.status]);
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
  const submit = async () => {
    if (!prompt.trim() || !workspace || busy) return;
    if (!state?.ready) {
      setModal("settings");
      setKeyImportOpen(true);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const task = await api.createTask({
        workspace,
        engine,
        prompt: prompt.trim(),
        skill: skill || undefined,
        parent: current?.workspace === workspace && current.engine === engine && current.status !== "rejected" ? current.id : undefined,
      });
      setPrompt("");
      setSkill("");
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
      if (added?.id) {
        await loadState();
        if (modal === "new-document") setDestination(added.id);
        else setWorkspace(added.id);
        return added.id;
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "Folder could not be added";
      if (modal === "new-document") setDocumentError(message);
      else setError(message);
    }
  };
  const addFile = async (picked?: File) => {
    if (!picked || !workspace) return;
    try {
      const result = await api.upload(workspace, picked);
      setFiles((old) =>
        old.includes(result.path) ? old : [...old, result.path],
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "File could not be added");
    }
  };
  const handleType = (value: string) => {
    setPrompt(value);
    const tail = value.slice(value.lastIndexOf("\n") + 1);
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
  const checkConnection = async () => {
    setConnectionState("checking");
    try {
      await api.check();
      setConnectionState("ok");
      await loadState();
    } catch (e) {
      setConnectionState("error");
      setError(e instanceof Error ? e.message : c.checkFailed);
    }
  };
  const openBrowser = async () => {
    try {
      await api.openBrowser("https://www.bing.com/");
    } catch (e) {
      setError(e instanceof Error ? e.message : c.browserOpenFailed);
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
  const closeDocument = () => {
    pendingDocument.current?.reject();
    pendingDocument.current = null;
    setArticle(null);
    setModal(null);
    setReport(null);
    setDocumentError("");
  };
  const createDocument = async () => {
    const name = documentName.trim();
    const isWord = /\.docx$/i.test(name);
    if (!/^[^\\/:*?"<>|]+\.(md|txt|docx)$/i.test(name) || !destination || ((report || article) && !isWord)) {
      setDocumentError(
        report || article ? (lang === "zh" ? "请输入 .docx 文件名。" : "Enter a .docx filename.") : c.documentHint,
      );
      return;
    }
    setCreatingDocument(true);
    try {
      const content = article ? new Uint8Array(await (await import("./word")).makeArticleWord(article, lang)) : isWord
        ? new Uint8Array(await (await import("./word")).makeWord(report ? "order" : template, lang, report ?? undefined))
        : "\n";
      const uploaded = await api.upload(
        destination,
        new File([content], name, {
          type: isWord ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : name.toLowerCase().endsWith(".md")
            ? "text/markdown"
            : "text/plain",
        }),
      );
      if (article) {
        pendingDocument.current?.resolve();
        pendingDocument.current = null;
        closeDocument();
        if (destination === workspace) setFiles(old => old.includes(uploaded.path) ? old : [...old, uploaded.path]);
        return;
      }
      setFiles((old) =>
        old.includes(uploaded.path) ? old : [...old, uploaded.path],
      );
      setDocumentName("");
      setWorkspace(destination);
      closeDocument();
      setSelected(null);
      setMiniApp(undefined);
      setActivePanel("workspace");
      setFile(uploaded.path);
      setWorkspaceFile(true);
      setDrawer(true);
    } catch (e) {
      setDocumentError(
        e instanceof Error ? e.message : "Could not create document",
      );
    } finally {
      setCreatingDocument(false);
    }
  };
  const importEncryptedKey = async () => {
    if (!/^sk-bar-v1-[0-9a-f]{64}$/.test(encryptedKey)) {
      setError(c.keyFormat);
      return;
    }
    if (!recovery) {
      setError(
        lang === "zh"
          ? "请选择恢复 JSON 文件。"
          : "Choose a recovery JSON file.",
      );
      return;
    }
    setImporting(true);
    try {
      await api.settings({ key: encryptedKey, recovery, password });
      setEncryptedKey("");
      setRecovery(null);
      setRecoveryName("");
      setPassword("");
      setKeyImportOpen(false);
      if (recoveryInput.current) recoveryInput.current.value = "";
      await loadState();
      setError(c.keyImported);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not import credentials");
    } finally {
      setImporting(false);
    }
  };
  const readRecovery = async (picked?: File) => {
    if (!picked) return;
    try {
      const data: unknown = JSON.parse(await picked.text());
      if (!data || typeof data !== "object" || Array.isArray(data))
        throw new Error(
          lang === "zh"
            ? "恢复文件必须是 JSON 对象。"
            : "Recovery file must contain a JSON object.",
        );
      setRecovery(data as Record<string, unknown>);
      setRecoveryName(picked.name);
    } catch (e) {
      setRecovery(null);
      setRecoveryName("");
      setError(e instanceof Error ? e.message : "Invalid recovery JSON");
    }
  };
  const showFile = (path: string, staged = false) => {
    setFile(path);
    setWorkspaceFile(!staged);
    setDrawer(true);
    setSidebarOpen(false);
  };
  const [recentDocuments, setRecentDocuments] = useState<string[]>([]);
  useEffect(() => {
    if (!workspace || !state?.local) return;
    const key = "lile-recent:" + workspace;
    let recent: string[] = [];
    try {
      const stored = JSON.parse(localStorage.getItem(key) || "[]");
      if (Array.isArray(stored)) recent = stored.filter((p) => typeof p === "string").slice(0, 4);
      if (file && workspaceFile && drawer && files.includes(file)) {
        recent = [file, ...recent.filter((p) => p !== file)].slice(0, 4);
        localStorage.setItem(key, JSON.stringify(recent));
      }
    } catch { /* Document access still works if browser storage is unavailable. */ }
    setRecentDocuments(recent.filter((p) => files.includes(p)));
  }, [workspace, state?.local, files, file, workspaceFile, drawer]);
  const changeWorkspace = (id: string) => {
    setWorkspace(id);
    setActivePanel("workspace");
    if (workspace !== id) {
      setSelected(null);
      setFile("");
      setWorkspaceFile(false);
      setDrawer(false);
    }
  };
  const createThread = () => {
    setActivePanel("workspace");
    setSidebarOpen(false);
    setSelected(null);
    setPrompt("");
    setFile("");
    setWorkspaceFile(false);
    setError("");
    setTimeout(() => input.current?.focus(), 50);
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (miniApp || !event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() === "k") {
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
  }, [miniApp]);
  const activateTask = (task: Task) => {
    if (task.report?.kind === "sales") {
      setWorkspace(task.workspace);
      setSelected(null);
      setRepeatReportId(task.status === "applied" ? task.id : "");
      setActivePanel("sales");
      setSidebarOpen(false);
      return;
    }
    setActivePanel("workspace");
    setSelected(task.id);
    setWorkspace(task.workspace);
    if (task.engine !== "local") setEngine(task.engine);
    setFile("");
    setWorkspaceFile(false);
    setDrawer(false);
    setSidebarOpen(false);
  };
  const tasks = state?.tasks || [];
  const latestSavedSales = tasks
    .filter((task) => task.workspace === workspace && task.report?.kind === "sales" && task.status === "applied")
    .sort((a, b) => b.created.localeCompare(a.created))[0];
  const searchResults = useMemo(() => {
    const q = search.toLowerCase();
    return {
      tasks: tasks
        .filter(
          (t) =>
            taskLabel(t, lang).toLowerCase().includes(q) ||
            t.prompt.toLowerCase().includes(q),
        )
        .slice(0, 8),
      files: files.filter((f) => f.toLowerCase().includes(q)).slice(0, 8),
    };
  }, [search, tasks, files, lang]);

  if (loading)
    return (
      <div className="boot-screen">
        <img className="brand-mark" src="/favicon.svg?v=2" alt="Lite Cowork" />
        <span>{c.loading}</span>
      </div>
    );
  if (!state)
    return (
      <main className="auth-screen">
        <div className="auth-card">
          <img className="brand-mark" src="/favicon.svg?v=2" alt="Lite Cowork" />
          <h1>{c.signIn}</h1>
          <p>{localizeError(authError) || c.tokenHint}</p>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api.authLocal(token);
                await loadState();
              } catch (ex) {
                setAuthError(ex instanceof Error ? ex.message : c.unauth);
              }
            }}
          >
            <label className="auth-label">
              {c.token}
              <input
                autoFocus
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="lile_…"
              />
            </label>
            <button className="primary-button" type="submit">
              {c.connect}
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
          <button className="secondary-button" onClick={loadState}>
            {c.connect}
          </button>
        </div>
      </main>
    );
  return (
    <EditorLanguage.Provider value={lang}>
    <div className="app-shell" data-theme={theme}>
      {!immersive && <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        <div className="sidebar-head">
          <div className="brand-lockup">
            <img className="brand-mark" src="/favicon.svg?v=2" alt="" />
            <span>Lite Cowork</span>
          </div>
          <button
            className="icon-button mobile-only"
            aria-label={lang === "zh" ? "关闭菜单" : "Close menu"}
            onClick={() => setSidebarOpen(false)}
          >
            <X size={17} />
          </button>
        </div>
        <button className="new-task-button" title={lang === "zh" ? "新建任务（Ctrl K）" : "New task (Ctrl K)"} onClick={createThread}>
          <MessageSquarePlus size={16} />
          <span>{c.new}</span>
          <kbd>Ctrl K</kbd>
        </button>
        <button
          title={lang === "zh" ? "搜索任务与文件（Ctrl /）" : "Search tasks and files (Ctrl /)"}
          className="nav-row"
          onClick={() => {
            setSearch("");
            setModal("search");
          }}
        >
          <Search size={16} />
          {c.search}
          <kbd>Ctrl /</kbd>
        </button>
        <button
          data-testid="miniapps-nav"
          className={`nav-row panel-nav ${activePanel === "miniapps" ? "active" : ""}`}
          onClick={openLibrary}
        >
          <LayoutGrid size={17} />
          {c.miniApps}
        </button>
        <div className="side-label">
          <span>{c.projects}</span>
          <button title={c.addFolder} onClick={addWorkspace}>
            <Plus size={15} />
          </button>
        </div>
        <div className="project-list">
          {state.workspaces.length ? (
            state.workspaces.map((w) => (
              <button
                key={w.id}
                className={`project-row ${workspace === w.id ? "selected" : ""}`}
                onClick={() => {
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
          ) : (
            <button className="empty-projects" onClick={addWorkspace}>
              <FolderOpen size={17} />
              <span>{c.empty}</span>
              <b>
                {c.addFolder} <Plus size={13} />
              </b>
            </button>
          )}
        </div>
        <div className="side-label recents-label">
          <span>{c.recents}</span>
          <MoreHorizontal size={15} />
        </div>
        <div className="thread-list">
          {tasks.slice(0, 30).map((task) => (
            <button
              key={task.id}
              className={`thread-row ${selected === task.id ? "active" : ""}`}
              onClick={() => activateTask(task)}
              title={task.prompt}
            >
              <span className={`task-status ${task.status}`} />
              <span>{taskLabel(task, lang)}</span>
            </button>
          ))}
          {!tasks.length && <div className="empty-recent">{c.emptyTasks}</div>}
        </div>
        <div className="sidebar-footer">
          <div className="connection">
            <span className="connection-dot" />
            <span>{c.online}</span>
            <span className="connection-detail">{lang === "zh" ? "本机" : "Local"}</span>
          </div>
          <button className="nav-row" onClick={() => setModal("settings")}>
            <Settings2 size={16} />
            {c.settings}
          </button>
          <button
            className="user-row"
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            <div className="avatar">{c.user.slice(0, 1)}</div>
            <div>
              <b>{c.connected}</b>
              <small>{c.online}</small>
            </div>
            <span className="theme-toggle">
              {theme === "dark" ? <Moon size={15} /> : <Sun size={15} />}
            </span>
          </button>
        </div>
      </aside>}
      {!immersive && sidebarOpen && (
        <button
          className="mobile-shade"
          aria-label={lang === "zh" ? "关闭菜单" : "Close menu"}
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <main className="main-column">
        {!immersive && <header className="topbar">
          <button
            className="icon-button mobile-only"
            onClick={() => setSidebarOpen(true)}
            aria-label={lang === "zh" ? "菜单" : "Menu"}
          >
            <Menu size={18} />
          </button>
          <div className="breadcrumbs">
            <span>
              {activePanel === "miniapps"
                ? miniApp?.name[lang] || miniApp?.name.en || c.miniApps
                : activePanel === "sales"
                  ? (lang === "zh" ? "销售周报" : "Sales report")
                : activePanel === "brain"
                  ? c.brain
                  : state.workspaces.find((w) => w.id === workspace)?.name ||
                    c.workspace}
            </span>
            {activePanel === "workspace" && current && (
              <>
                <ChevronRight size={13} />
                <span className="crumb-current">{taskLabel(current, lang)}</span>
              </>
            )}
          </div>
          <div className="top-actions">
            <button
              className="icon-button"
              title={c.openFiles}
              onClick={async () => {
                if (workspace) {
                  try {
                    setFiles(
                      (
                        await api.files(
                          workspace,
                          current &&
                            (current.status === "done" ||
                              current.status === "applied" || current.status === "rejected")
                            ? current.id
                            : undefined,
                        )
                      ).files || [],
                    );
                  } catch {}
                }
                setDrawer(true);
              }}
            >
              <AlignLeft size={17} />
            </button>
            <button
              className="top-action new-document-trigger"
              title={c.newDocument}
              aria-label={c.newDocument}
              onClick={() => {
                setReport(null);
                setDestination(workspace);
                setTemplate("blank");
                setDocumentName("");
                setDocumentError("");
                setModal("new-document");
              }}
            >
              <FilePlus2 size={17} />
              <span>{c.newDocument}</span>
            </button>
            <button
              className="top-action browser-trigger"
              title={c.openBrowser}
              aria-label={c.openBrowser}
              onClick={openBrowser}
            >
              <Globe2 size={17} />
              <span>{c.openBrowser}</span>
            </button>
            <button
              className="icon-button lang-button"
              onClick={() => setLang(lang === "zh" ? "en" : "zh")}
              aria-label={c.language}
              title={c.language}
            >
              <Languages size={16} />
            </button>
            <button
              className="icon-button mobile-hide"
              data-testid="open-settings"
              aria-label={c.settings}
              title={c.settings}
              onClick={() => setModal("settings")}
            >
              <Settings2 size={17} />
            </button>
          </div>
        </header>}
        {error && (
          <div className="toast">
            <span>{localizeError(error)}</span>
            <button onClick={() => setError("")}>
              <X size={14} />
            </button>
          </div>
        )}
        <section className="workspace-content">
          {activePanel === "miniapps" ? (
            <MiniApps current={miniApp} onOpen={setMiniApp} lang={lang}
              onBack={() => setActivePanel(originPanel.current)} onExit={exitMiniApp}
              onLanguage={() => setLang(lang === "zh" ? "en" : "zh")}
              onSettings={() => setModal("settings")} onDocument={openDocument} onReport={openReport} />
          ) : activePanel === "sales" ? (
            <SalesReport
              lang={lang}
              workspaces={state.workspaces}
              tasks={tasks}
              initialWorkspace={repeatReportId ? undefined : workspace}
              repeatTaskId={repeatReportId || undefined}
              onCreated={() => { void loadState(); }}
              onAddWorkspace={addWorkspace}
            />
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
          ) : !current ? (
            <div className="home-view">
              <div className="hero">
                <div className="hero-mark">
                  <img className="brand-mark" src="/favicon.svg?v=2" alt="" />
                </div>
                <h1>{c.title}</h1>
                <p>{c.subtitle}</p>
              </div>
              <Composer
                c={c}
                workspace={workspace}
                workspaces={state.workspaces}
                onWorkspace={changeWorkspace}
                prompt={prompt}
                setPrompt={handleType}
                onSubmit={submit}
                busy={busy}
                state={state}
                suggestions={suggestions}
                insertSuggestion={insertSuggestion}
                files={files}
                input={input}
                fileInput={fileInput}
                addFile={addFile}
                skill={skill}
                setSuggestions={setSuggestions}
                onAddWorkspace={addWorkspace}
              />
              <div className="home-quick-actions">
                <button data-testid="open-documents" className="quick-open-files" onClick={async () => {
                  if (!workspace && !(await addWorkspace())) return;
                  setFile("");
                  setDrawer(true);
                }}>
                  <FolderOpen size={15} />{lang === "zh" ? "浏览文件" : "Browse files"}
                </button>
                <button data-testid="sales-report-action" className="sales-report-action" onClick={() => { setRepeatReportId(""); setActivePanel("sales"); }}>
                  <ClipboardList size={15} />{lang === "zh" ? "销售周报" : "Sales report"}
                </button>
                {latestSavedSales?.report && <button data-testid="sales-repeat-home" className="sales-repeat-home" onClick={() => {
                  setRepeatReportId(latestSavedSales.id);
                  setActivePanel("sales");
                }}><RefreshCw size={14} />{lang === "zh" ? "再做一次" : "Do it again"}<small>{latestSavedSales.report.outputPath}</small></button>}
              </div>
              <div className="home-safety-note" data-testid="review-safety-note">
                <ShieldCheck size={13} />
                {lang === "zh" ? "本地文件离线可用 · 代理更改会按权限设置等待审核" : "Local files work offline · Agent changes follow your review settings"}
              </div>
              {recentDocuments.length > 0 && (
                <div className="start-recents">
                  <span>{lang === "zh" ? "最近打开" : "Recent files"}</span>
                  {recentDocuments.map((path) => <button key={path} title={path}
                    onClick={() => showFile(path)}>{path}</button>)}
                </div>
              )}
            </div>
          ) : (
            <div className="thread-view">
              <div className="thread-scroll">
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
                        {current.engine === "claude" ? "Claude Code" : "Codex"}
                      </b>
                      <span>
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
                  {current.status === "running" ||
                  current.status === "queued" ? (
                    <div className="live-line">
                      <span className="typing-dots">
                        <i />
                        <i />
                        <i />
                      </span>
                      {current.status === "queued" ? c.queued : c.running}
                    </div>
                  ) : null}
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
                    <div className="change-strip">
                      <span>
                        <FileText size={14} />
                        {current.changes.length} {c.changes}
                      </span>
                      <div>
                        {current.changes.slice(0, 3).map((change) => (
                          <button
                            key={change.path}
                            onClick={() => showFile(change.path, true)}
                          >
                            <i className={`change-dot ${change.kind}`} />
                            {change.path}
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
              <div className="thread-composer">
                <Composer
                  c={c}
                  workspace={workspace}
                  workspaces={state.workspaces}
                  onWorkspace={changeWorkspace}
                  prompt={prompt}
                  setPrompt={handleType}
                  onSubmit={submit}
                  busy={busy}
                  state={state}
                  suggestions={suggestions}
                  insertSuggestion={insertSuggestion}
                  files={files}
                  input={input}
                  fileInput={fileInput}
                  addFile={addFile}
                  skill={skill}
                  setSuggestions={setSuggestions}
                  onAddWorkspace={addWorkspace}
                  compact
                />
                <div className="thread-actions">
                  {!isTerminal(current.status) && (
                    <button
                      className="stop-button"
                      onClick={async () => {
                        try {
                          await api.cancel(current.id);
                          await loadState();
                        } catch (e) {
                          setError(
                            e instanceof Error
                              ? e.message
                              : "Unable to stop task",
                          );
                        }
                      }}
                    >
                      <Square size={13} fill="currentColor" />
                      {c.stop}
                    </button>
                  )}

                </div>
              </div>
            </div>
          )}
        </section>
      </main>
      {drawer && (
        <aside
          style={activePanel === "miniapps" ? {display:"none"} : undefined}
          className={`artifact-drawer ${file ? "preview-open" : ""} ${drawerExpanded ? "expanded" : ""}`}
        >
          <div className="drawer-head">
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
            <button
              className="icon-button"
              aria-label={c.close}
              onClick={() => {
                setDrawer(false);
                setDrawerExpanded(false);
              }}
            >
              <PanelRightClose size={17} />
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
            <button onClick={() => fileInput.current?.click()} title={c.attach}>
              <Plus size={15} />
            </button>
          </div>
          <div className="drawer-file-list">
{current?.changes.length ? (
            <>
              <div className="drawer-section-label">
                {c.changes.toUpperCase()}
              </div>
              {current.changes.map((x) => (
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
          ) : null}
          <div className="drawer-section-label">{c.files.toUpperCase()}</div>
          {files.map((path) => (
            <button
              key={path}
              className={`file-row ${file === path ? "active" : ""}`}
              onClick={() =>
                showFile(
                  path,
                  !!current &&
                    (current.status === "done" || current.status === "applied" || current.status === "rejected"),
                )
              }
            >
              <FileText size={15} />
              <span>{path}</span>
            </button>
          ))}
          {!files.length && (
            <div className="drawer-empty">
              <FolderOpen size={20} />
              {c.noFiles}
            </div>
          )}
          </div>
          {file && (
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
            ref={fileInput}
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
                    <span>{taskLabel(t, lang)}</span>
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
      {modal === "new-document" && (
        <ModalShell title={article ? (lang === "zh" ? "导出 Word 稿件" : "Export article to Word") : report ? (lang === "zh" ? "保存订货报告" : "Save order report") : c.newDocument}
          close={() => { if (!creatingDocument) closeDocument(); }}>
          <form
            className="new-document-form"
            onSubmit={(event) => {
              event.preventDefault();
              void createDocument();
            }}
          >
            {article ? <p>{article.title}</p> : report ? <p>{report.store} · {report.date} · {lang === "zh"
              ? `${report.rows.length} 条已审核记录。仅生成本地草稿，不提交订单。`
              : `${report.rows.length} reviewed. Local draft only. No order will be sent.`}</p> : <>
              <p>{c.documentHint}</p>
              <div className="document-choices">
                <button type="button" data-testid="word-blank" onClick={() => {
                  setTemplate("blank");
                  setDocumentName(lang === "zh" ? "新文档.docx" : "Document.docx");
                  setDocumentError("");
                }}>{lang === "zh" ? "空白 Word 文档" : "Blank Word document"}</button>
                <button type="button" data-testid="word-memo" onClick={() => {
                  setTemplate("memo");
                  setDocumentName(lang === "zh" ? "每周备忘录.docx" : "Weekly memo.docx");
                  setDocumentError("");
                }}>{lang === "zh" ? "每周备忘录" : "Weekly memo"}</button>
              </div>
            </>}
            <label htmlFor="destination-workspace">{lang === "zh" ? "保存到" : "Save in"}</label>
            <div className="document-choices">
              <select id="destination-workspace" value={destination} disabled={creatingDocument}
                onChange={(event) => { setDestination(event.target.value); setDocumentError(""); }}>
                {!destination && <option value="">{c.addFolder}</option>}
                {state.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
              <button type="button" disabled={creatingDocument} onClick={addWorkspace}>{c.addFolder}</button>
            </div>
            <label htmlFor="new-document-name">{c.documentName}</label>
            <input
              id="new-document-name"
              autoFocus
              value={documentName}
              onChange={(event) => {
                setDocumentName(event.target.value);
                setDocumentError("");
              }}
              placeholder="notes.md"
              autoComplete="off"
            />
            {documentError && <div className="form-error">{localizeError(documentError)}</div>}
            <div className="document-format-hint">{article || report ? ".docx" : ".docx · .md · .txt"}</div>
            <div className="new-document-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={closeDocument}
                disabled={creatingDocument}
              >
                {c.cancel}
              </button>
              <button
                type="submit"
                className="primary-button"
                data-testid={article ? "save-article" : report ? "save-order-report" : "create-document"}
                disabled={creatingDocument || !destination || !documentName.trim()}
              >
                {creatingDocument ? (
                  <LoaderCircle size={15} className="spin" />
                ) : (
                  <FilePlus2 size={15} />
                )}
                {article ? (lang === "zh" ? "保存" : "Save") : report ? (lang === "zh" ? "保存并打开" : "Save and open") : c.createDocument}
              </button>
            </div>
          </form>
        </ModalShell>
      )}
      {modal === "settings" && (
        <ModalShell title={c.settingsTitle} close={() => setModal(null)}>
          <div className="settings-group language-group">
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
            <div className="segmented">
              <button
                className={theme === "light" ? "selected" : ""}
                onClick={() => setTheme("light")}
              >
                <Sun size={15} />
                {c.light}
              </button>
              <button
                className={theme === "dark" ? "selected" : ""}
                onClick={() => setTheme("dark")}
              >
                <Moon size={15} />
                {c.dark}
              </button>
            </div>
          </div>
          <div className="settings-group">
            <div className="settings-label"><span>{lang === "zh" ? "代理引擎" : "Agent engine"}</span></div>
            <div className="segmented" role="group" aria-label={lang === "zh" ? "代理引擎" : "Agent engine"}>
              <button data-testid="engine-claude" aria-pressed={engine === "claude"} className={engine === "claude" ? "selected" : ""} onClick={() => setEngine("claude")}>Claude Code</button>
              <button data-testid="engine-codex" aria-pressed={engine === "codex"} className={engine === "codex" ? "selected" : ""} onClick={() => setEngine("codex")}>Codex</button>
            </div>
          </div>
          <div className="settings-group settings-tools">
            <div className="settings-label"><span>{lang === "zh" ? "工作区工具" : "Workspace tools"}</span></div>
            <button className="secondary-button" data-testid="manage-skills" onClick={() => setModal("skills")}>
              <Sparkles size={15} />{lang === "zh" ? `管理技能 (${state.skills.filter((s) => s.enabled).length})` : `Manage skills (${state.skills.filter((s) => s.enabled).length})`}
            </button>
            <button className="secondary-button" data-testid="manage-memory" onClick={() => { setModal(null); setActivePanel("brain"); }}>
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
          <div className="settings-group">
            <div className="settings-label">
              <span>{c.credentials}</span>

            </div>
            <div className="credential-status">
              <span
                className={`credential-dot ${state.ready ? "configured" : ""}`}
              />
              <b>{state.ready ? c.configured : c.askAdmin}</b>
            </div>
            <button
              className="secondary-button connection-check"
              disabled={connectionState === "checking"}
              onClick={checkConnection}
            >
              {connectionState === "checking" ? (
                <LoaderCircle className="spin" size={14} />
              ) : (
                <Activity size={14} />
              )}
              {connectionState === "ok" ? c.checkOk : c.checkConnection}
            </button>
          </div>
          <details
            className="key-import"
            open={keyImportOpen}
            onToggle={(e) => setKeyImportOpen(e.currentTarget.open)}
          >
            <summary>
              <span>{c.importEncrypted}</span>
              <ChevronDown size={14} />
            </summary>
            <div className="key-import-body">
              <label>
                {c.encryptedKey}
                <input
                  className="settings-input"
                  spellCheck={false}
                  autoComplete="off"
                  value={encryptedKey}
                  onChange={(e) => setEncryptedKey(e.target.value)}
                  placeholder="sk-bar-v1-…"
                />
              </label>
              <small>{c.keyFormat}</small>
              <label>
                {c.recoveryFile}
                <input
                  ref={recoveryInput}
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => void readRecovery(e.target.files?.[0])}
                />
                {recoveryName && (
                  <span className="recovery-name">
                    <Check size={12} />
                    {recoveryName}
                  </span>
                )}
              </label>
              <label>
                {c.password}
                <input
                  className="settings-input"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
              <small>{c.passwordHint}</small>
              <button
                className="secondary-button import-key-button"
                disabled={importing}
                onClick={importEncryptedKey}
              >
                {importing ? (
                  <LoaderCircle className="spin" size={14} />
                ) : (
                  <ShieldCheck size={14} />
                )}
                {c.saveKey}
              </button>
            </div>
          </details>
          <div className="settings-footer">
            <ShieldCheck size={15} />
            {c.localOnly}
          </div>
        </ModalShell>
      )}
      {modal === "skills" && (
        <ModalShell title={c.skills} close={() => setModal(null)}>
          <div className="skill-manager">
            {state.skills.map((s) => (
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
            <button
              className="secondary-button import-skill"
              onClick={async () => {
                const path = window.prompt(
                  lang === "zh"
                    ? "输入技能文件夹路径"
                    : "Enter the skill folder path",
                );
                if (path)
                  try {
                    await api.importSkill(path);
                    await loadState();
                  } catch (e) {
                    setError(
                      e instanceof Error ? e.message : "Unable to import skill",
                    );
                  }
              }}
            >
              <Plus size={15} />
              {c.importSkill}
            </button>
          </div>
        </ModalShell>
      )}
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
  onAddWorkspace: () => void;
  compact?: boolean;
}) {
  const list =
    suggestions === "skills"
      ? state.skills.filter((s) => s.enabled)
      : state.workspaces.length
        ? files
        : [];
  const hasWorkspace = !!workspace;
  return (
    <div className={`composer-card ${compact ? "compact" : ""}`}>
      <div className="composer-input-wrap">
        <textarea
          ref={input}
          rows={compact ? 3 : 4}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              onSubmit();
            }
            if (e.key === "Escape") setSuggestions(null);
          }}
          placeholder={hasWorkspace ? c.placeholder : c.startHere}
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
        {!compact && !hasWorkspace && (
          <button className="choose-project" onClick={onAddWorkspace}>
            <Plus size={14} />
            {c.addFolder}
          </button>
        )}
      </div>
      <div className="composer-toolbar">
        <div className="composer-left">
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
          <button
            className="attach-button"
            onClick={() => fileInput.current?.click()}
            title={c.attach}
          >
            <Paperclip size={16} />
            {!compact && <span>{c.attach}</span>}
          </button>
          <button
            className="send-button"
            disabled={!prompt.trim() || !workspace || busy}
            onClick={onSubmit}
            title={c.run}
          >
            {busy ? (
              <LoaderCircle size={16} className="spin" />
            ) : (
              <Send size={16} />
            )}
          </button>
        </div>
      </div>
      <div className="composer-hints">
        <span>
          {skill ? (
            <>
              <Sparkles size={12} />
              {skill} ·{" "}
            </>
          ) : null}
          {c.command}
        </span>
        <kbd>Ctrl ↵</kbd>
      </div>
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
      if (event.key === "Escape") close();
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
