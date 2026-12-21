import {ReportFiles} from "./ReportFiles";
import { useEffect, useRef, useState } from "react";
import { ArrowUp, Blocks, FileText, LoaderCircle, Mic, Paperclip, Plus, Square } from "lucide-react";
import type { AppState } from "./types";
import { SkillIcon } from "./Skills";

export const copy = {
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
    fullMode: "完全访问",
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
    fullMode: "Full access",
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
export function Composer({
  appPlaceholder,
  onReportAnswer,
  runInApp,
  documentName,
  accessControl,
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
  appPlaceholder?: string;
  runInApp?: import('./WorkspaceTask').StartTask;
  onReportAnswer?: (question:string,answer:string)=>void;
  documentName?: string;
  accessControl: React.ReactNode;
  c: typeof copy.en;
  workspace: string;
  workspaces: AppState["workspaces"];
  onWorkspace: (id: string) => void;
  prompt: string;
  setPrompt: (s: string) => void;
  onSubmit: () => void;
  onStop?: () => Promise<void>;
  busy: boolean;
  state: Pick<AppState, "skills" | "workspaces">;
  suggestions: "files" | "skills" | null;
  insertSuggestion: (v: string, k: "files" | "skills") => void;
  files: string[];
  input: React.RefObject<HTMLTextAreaElement>;
  attachment: File[] | null;
  onSelectAttachment?: (file: File[], replace?:boolean) => void;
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
    if (attachment?.length && runInApp) return setPreview('all');
    if (attachment && attachment.length>1 && !skill) return setPreview("all");
    const report = attachment?.find(f=>/\.(csv|tsv|xlsx?|xlsm|xlsb|ods|txt|md|json|docx|pdf)$/i.test(f.name));
    if (report && !skill) setPreview(report);
    else onSubmit();
  };
  const hasWorkspace = !!workspace || !!documentName;
  const composerFileInput = useRef<HTMLInputElement>(null);
  const [stopping, setStopping] = useState(false);
  const [voiceHint, setVoiceHint] = useState(false);
  const zh = c.skills === "技能";
  const placeholder = appPlaceholder || (documentName
    ? (zh ? `告诉 AI 如何修改 ${documentName}` : `Ask AI to edit ${documentName}`)
    : hasWorkspace ? c.placeholder : c.startHere);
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
      <div className="composer-input-wrap" title={documentName || c.command}>
        <textarea
          ref={input}
          data-voice-draft=""
          aria-label={placeholder}
          readOnly={Boolean(documentName && busy)}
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
          placeholder={placeholder}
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
      {!!attachment?.length && <ReportFiles runInApp={runInApp} useCopies={copies=>{onSelectAttachment?.(copies,true);setPrompt("");selectPreview()}} answered={onReportAnswer} open={preview} select={selectPreview} files={attachment} zh={zh} prompt={prompt} busy={busy} remove={onRemoveAttachment} />}
      {voiceHint && <div role="status" className="voice-hint">{zh
        ? "如未打开语音输入，请按 Win + H。Windows 使用在线语音识别，发送前请检查草稿。"
        : "If voice typing doesn’t open, press Win + H. Windows uses online speech recognition. Review before sending."}</div>}
      <div className="composer-toolbar">
        <div className="composer-left">
          {(!appPlaceholder || onSelectAttachment) && <button
            className="attach-button"
            onClick={() => {
              if (composerFileInput.current) composerFileInput.current.value = "";
              composerFileInput.current?.click();
            }}
            disabled={busy}
            aria-label={c.attach} title={c.attach}
          >
            <Paperclip size={18} />
          </button>}
          {accessControl}

          {workspaces.length > 0 && <>
            <select
              className="workspace-select"
              value={workspace}
              onChange={(e) => onWorkspace(e.target.value)}
              aria-label={c.workspace}
            >
              <option value="" disabled hidden>{c.select}</option>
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
              disabled={!prompt.trim() || !hasWorkspace || busy} onClick={send}>
              {busy ? <LoaderCircle size={16} className="spin" /> : <ArrowUp size={23} aria-hidden="true" />}
            </button>
          )}
        </div>
      </div>
      {!appPlaceholder && <div className="composer-hints">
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
      </div>}
      <input
        ref={composerFileInput}
        hidden
        type="file" multiple
        onChange={(event) => {
          const picked = Array.from(event.currentTarget.files || []);
          event.currentTarget.value = "";
          if (picked.length) onSelectAttachment?.(picked);
        }}
      />
    </div>
  );
}
