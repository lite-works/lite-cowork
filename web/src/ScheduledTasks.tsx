import { api, request as call } from "./api";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Clock3, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { Lang } from "./viewers/language";
import "./scheduled-tasks.css";

type Schedule = {
  workspace?: string;
  recipeVersion?: number;
  id: string;
  name: string;
  kind: "prompt" | "app";
  prompt?: string;
  appId?: string;
  action?: string;
  config?: Record<string, unknown>;
  cadence: "once" | "daily" | "weekly";
  time: string;
  weekday?: number;
  enabled: boolean;
  nextRun?: string;
  lastRun?: string;
  lastError?: string;
  flow?: { label: string; status: "pending" | "running" | "done" | "error" }[];
  result?: string;
};


const text = {
  en: { title: "Scheduled tasks", subtitle: "Run prompts or LiteApps on a schedule.", add: "New schedule", name: "Name", nameDefault: "Scheduled task", task: "Prompt", app: "LiteApp", newsEditor: "News Editor", modePrompt: "Prompt task", modeApp: "App automation", action: "Action", when: "Schedule", once: "Once", daily: "Every day", weekly: "Every week", time: "Time", weekday: "Day", days: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], save: "Save schedule", cancel: "Cancel", loading: "Loading schedules…", empty: "No scheduled tasks yet.", run: "Run now", pause: "Pause", resume: "Resume", delete: "Delete", flow: "News flow", example: "Daily News", region: "Region", stories: "Stories", drafts: "Drafts ready for review", error: "Could not load schedules.", status: { pending: "Pending", running: "Running", done: "Complete", error: "Failed" } },
  zh: { title: "计划任务", subtitle: "按计划运行提示词或 LiteApp。", add: "新建计划", name: "名称", nameDefault: "计划任务", task: "提示词", app: "LiteApp", newsEditor: "新闻编辑器", modePrompt: "提示词任务", modeApp: "应用自动化", action: "操作", when: "频率", once: "一次", daily: "每天", weekly: "每周", time: "时间", weekday: "星期", days: ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"], save: "保存计划", cancel: "取消", loading: "正在加载计划…", empty: "还没有计划任务。", run: "立即运行", pause: "暂停", resume: "恢复", delete: "删除", flow: "新闻流程", example: "每日新闻", region: "地区", stories: "条数", drafts: "草稿待审核", error: "无法加载计划。", status: { pending: "等待中", running: "运行中", done: "已完成", error: "失败" } },
};

function newsMessage(value: string, lang: Lang) {
  if (lang === "en") return value.replace(/^1 stories /, "1 story ").replace(/^1 drafts /, "1 draft ")
    .replace(/^Wrote 1 drafts for (.+)\. They wait for review in News Editor\.$/, "One draft for $1 is ready for review in News Editor.");
  const labels: Record<string,string> = {
    "Waiting for manual review":"等待人工审核", "No story collected":"未获取到新闻",
    "No story selected":"未选中新闻", "No new stories":"没有新报道",
    "Draft failed":"稿件生成失败", "No draft written":"未生成稿件",
    "Drafts already saved":"稿件已保存", "Another session saved these drafts.":"其他会话已保存这些稿件。",
    "All matching stories already have drafts.":"所有匹配的报道均已有稿件。",
    "no source returned a story":"未获取到新闻，请检查网络和来源。",
    "no story matched the requested region":"未找到符合所选地区的报道。",
    "the provider returned no usable draft":"AI 服务未返回可用稿件。请检查模型设置后重试。",
  };
  if (Object.hasOwn(labels, value)) return labels[value];
  return value.replace(/^Source (.+) failed$/, "无法读取来源 $1")
    .replace(/^(\d+) stories collected$/, "已获取 $1 条新闻")
    .replace(/^(\d+) stories selected$/, "已选择 $1 条新闻")
    .replace(/^(\d+) drafts written$/, "已生成 $1 篇稿件")
    .replace(/^Wrote (\d+) drafts for (.+)\. They wait for review in News Editor\.$/, "已为 $2 生成 $1 篇稿件，请在新闻编辑器中审核。")
    .replace(/^the draft could not be written \((\d+) already saved\).+$/, "生成失败，已保存 $1 篇。请检查 AI 服务设置后重试。");
}

type Run = {taskId?:string;id: string; started: string; status: "running"|"done"|"error"|"interrupted"; result?: string; error?: string};

function RunHistory({id, lang,openTask}: {id:string; lang: Lang;openTask:(id:string)=>void}) {
  const [open, setOpen] = useState(false);
  const [runs, setRuns] = useState<Run[]>();
  const [failed, setFailed] = useState(false);
  const zh = lang === "zh";
  const labels = zh
    ? {running:"运行中", done:"已完成", error:"失败", interrupted:"已中断"}
    : {running:"Running", done:"Completed", error:"Failed", interrupted:"Interrupted"};
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let timer: number;
    async function load() {
      try {
        const data = await call<{runs: Run[]}>(`/api/schedules/${encodeURIComponent(id)}/runs`);
        if (!disposed) {setRuns(data.runs ?? []); setFailed(false);}
      } catch {
        if (!disposed) setFailed(true);
      }
      if (!disposed) timer = window.setTimeout(load, 4000);
    }
    void load();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [id, open]);
  return <details className="schedule-history" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{zh ? "运行记录" : "Run history"}</summary>
    {failed ? <p role="alert">{zh ? "暂时无法读取记录，正在重试。" : "Couldn’t load history. Retrying…"}</p>
      : !runs ? <p>{text[lang].loading}</p>
      : !runs.length ? <p>{zh ? "还没有运行记录" : "No runs yet"}</p>
      : runs.map(run => <div key={run.id}>
          <time dateTime={run.started}>{new Date(run.started).toLocaleString(zh ? "zh-CN" : "en-US")}</time>
          <strong>{labels[run.status]}</strong>
          {run.taskId && <button className="secondary-button" onClick={()=>openTask(run.taskId!)}>{zh?"查看任务":"Open task"}</button>}
          {(run.error || run.result) && <p>{newsMessage(run.error || run.result || "", lang)}</p>}
        </div>)}
  </details>;
}

export function ScheduledTasks({ recipe:initialRecipe, lang, onClose, folders, initialWorkspace, openTask }: { lang: Lang; onClose: () => void; folders:import("./types").Workspace[];recipe?:import("./Recipes").Recipe;initialWorkspace:string;openTask:(id:string)=>void }) {
  const t = text[lang];
  const [rows, setRows] = useState<Schedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [recipe,setRecipe] = useState(initialRecipe);
  const [editing, setEditing] = useState(!!recipe);
  const [kind, setKind] = useState<"prompt" | "app">("prompt");
  const [workspace,setWorkspace] = useState(recipe?.workspace||initialWorkspace);
  const [name, setName] = useState(recipe?.name||"");
  const [prompt, setPrompt] = useState(recipe?.prompt||"");
  const [appId, setAppId] = useState("news");
  const [action, setAction] = useState("daily-news");
  const [region, setRegion] = useState("calgary");
  const [language, setLanguage] = useState(lang === "zh" ? "zh-CN" : "en");
  const [count, setCount] = useState("5");
  const [cadence, setCadence] = useState<Schedule["cadence"]>("daily");
  const [time, setTime] = useState("08:00");
  const [weekday, setWeekday] = useState(new Date().getDay());
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try { setRows((await call<{ schedules: Schedule[] }>("/api/schedules")).schedules ?? []); }
    catch (e) { setError(e instanceof Error ? e.message : t.error); }
    finally { setLoading(false); }
  }, [t.error]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const create = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError("");
    try {
      await call("/api/schedules", { method: "POST", body: JSON.stringify({ name: name || (kind === "app" ? t.example : t.nameDefault), kind, recipeId:recipe?.id, recipeVersion:recipe?.version, params:recipe?.params, workspace:kind==="prompt"?workspace:undefined, prompt: kind === "prompt" ? prompt : undefined, appId: kind === "app" ? appId : undefined, action: kind === "app" ? action : undefined, config: kind === "app" ? { region, count: Number(count), language } : undefined, cadence, time, weekday: cadence === "weekly" ? weekday : undefined, enabled: true }) });
      setEditing(false); setRecipe(undefined); setName(""); setPrompt(""); await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : t.error); } finally { setBusy(false); }
  };
  const mutate = async (id: string, actionName: "run" | "toggle" | "delete") => {
    if (actionName==="delete"&&!window.confirm(lang==="zh"?"删除此计划和它的运行记录？":"Delete this schedule and its run history?")) return;
    setBusy(true); setError("");
    try {
      if (actionName === "delete") await call(`/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE" });
      else await call(`/api/schedules/${encodeURIComponent(id)}/${actionName}`, { method: "POST", body: "{}" });
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : t.error); } finally { setBusy(false); }
  };

  return <main className="scheduled-page" data-testid="scheduled-tasks-page">
    <header className="scheduled-head"><button className="top-action" onClick={onClose} aria-label={lang === "zh" ? "返回" : "Back"}><ArrowLeft size={18}/></button><div><h1>{t.title}</h1><p>{t.subtitle}</p></div><button className="primary-button" data-testid="schedule-new" disabled={editing || busy} onClick={() => {setRecipe(undefined);setName("");setPrompt("");setEditing(true)}}><Plus size={16}/>{t.add}</button></header>
    {error && <div className="scheduled-error" role="alert">{error}</div>}
    {editing && <form className="schedule-form" onSubmit={create}>
      {recipe && <strong>{recipe.name} · v{recipe.version}</strong>}
      <small>{lang==="zh"?"本机时间":"Local time"} · {Intl.DateTimeFormat().resolvedOptions().timeZone}</small>
      <div hidden={!!recipe} className={recipe?"":"schedule-tabs"}><button type="button" className={kind === "prompt" ? "active" : ""} aria-pressed={kind === "prompt"} onClick={() => setKind("prompt")}>{t.modePrompt}</button><button type="button" className={kind === "app" ? "active" : ""} aria-pressed={kind === "app"} onClick={() => setKind("app")}>{t.modeApp}</button></div>
      {kind==="prompt" && <label>{lang==="zh"?"工作区":"Workspace"}<select disabled={!!recipe} required value={workspace} onChange={e=>setWorkspace(e.target.value)}>
        <option value="">{lang==="zh"?"请选择工作区":"Choose a workspace"}</option>
        {folders.map(f=><option key={f.id} value={f.id}>{f.path||f.name}</option>)}
      </select></label>}
      <label>{t.name}<input value={name} onChange={e => setName(e.target.value)} placeholder={kind === "app" ? t.example : ""}/></label>
      {kind === "prompt" ? <label>{t.task}<textarea readOnly={!!recipe} required value={prompt} onChange={e => setPrompt(e.target.value)}/></label> : <><label>{t.app}<select value={appId} onChange={e => setAppId(e.target.value)}><option value="news">{t.newsEditor}</option></select></label><label>{t.action}<select value={action} onChange={e => setAction(e.target.value)}><option value="daily-news">{t.example}</option></select></label><div className="schedule-fields"><label>{t.region}<select value={region} onChange={e => setRegion(e.target.value)}>
        <option value="calgary">{lang === "zh" ? "卡尔加里" : "Calgary"}</option>
        <option value="alberta">{lang === "zh" ? "阿尔伯塔省" : "Alberta"}</option>
        <option value="vancouver">{lang === "zh" ? "温哥华" : "Vancouver"}</option>
        <option value="canada">{lang === "zh" ? "加拿大" : "Canada"}</option>
      </select></label><label>{lang === "zh" ? "稿件语言" : "Draft language"}
        <select value={language} onChange={e => setLanguage(e.target.value)}>
          <option value="zh-CN">简体中文</option><option value="en">English</option>
        </select></label><label>{t.stories}<input type="number" required min="1" max="10" value={count} onChange={e => setCount(e.target.value)}/></label></div></>}
      <div className="schedule-fields"><label>{t.when}<select value={cadence} onChange={e => setCadence(e.target.value as Schedule["cadence"])}><option value="once">{t.once}</option><option value="daily">{t.daily}</option><option value="weekly">{t.weekly}</option></select></label>{cadence === "weekly" && <label>{t.weekday}<select value={weekday} onChange={e => setWeekday(Number(e.target.value))}>{t.days.map((day, index) => <option value={index} key={day}>{day}</option>)}</select></label>}<label>{t.time}<input type="time" required value={time} onChange={e => setTime(e.target.value)}/></label></div>
      <small>{lang === "zh" ? "使用本机时间。请保持 Lite Cowork 运行。" : "Uses local time. Keep Lite Cowork running for scheduled tasks."}</small>
      <footer><button type="button" className="secondary-button" onClick={() => setEditing(false)}>{t.cancel}</button><button className="primary-button" disabled={busy}>{t.save}</button></footer>
    </form>}
    {loading ? <div className="scheduled-empty"><RefreshCw size={18}/>{t.loading}</div> : rows.length === 0 ? <div className="scheduled-empty"><Clock3 size={20}/>{t.empty}</div> : <div className="schedule-list">{rows.map(row => {
      const cadenceLabel = row.cadence === "weekly" ? `${t.weekly} · ${t.days[row.weekday ?? 0]}` : row.cadence === "daily" ? t.daily : t.once;
      const nextRunLabel = row.nextRun ? new Date(row.nextRun).toLocaleString(lang === "zh" ? "zh-CN" : "en-US") : "";
      return <article className="schedule-card" key={row.id}><header><div><h2>{row.name}{row.recipeVersion ? ` · v${row.recipeVersion}` : ""}</h2>{row.workspace && <small>{folders.find(f=>f.id===row.workspace)?.name || row.workspace}</small>}<p>{row.enabled ? `${cadenceLabel} · ${row.time}` : (lang === "zh" ? "已暂停" : "Paused")}{nextRunLabel ? ` · ${nextRunLabel}` : ""}</p></div><div className="schedule-actions"><button type="button" aria-label={t.run} title={t.run} disabled={busy} onClick={() => void mutate(row.id, "run")}><Play size={15}/></button><button type="button" aria-label={row.enabled ? t.pause : t.resume} title={row.enabled ? t.pause : t.resume} disabled={busy} onClick={() => void mutate(row.id, "toggle")}><Clock3 size={15}/></button><button type="button" aria-label={t.delete} title={t.delete} disabled={busy} onClick={() => void mutate(row.id, "delete")}><Trash2 size={15}/></button></div></header>{row.lastError && <p className="scheduled-error">{newsMessage(row.lastError, lang)}</p>}{row.kind === "app" && row.appId === "news" && <section className="news-flow"><h3>{t.flow}</h3>{!row.flow?.length && !row.lastRun && <p>{lang === "zh" ? "运行结束后将在此显示结果" : "Results appear here when the run finishes."}</p>}<ol role="list">{(row.flow ?? []).map((step, i) => <li key={`${step.label}-${i}`} className={`flow-${step.status}`}><span aria-hidden="true">{step.status === "done" ? "✓" : step.status === "error" ? "!" : "·"}</span><span className="flow-status">{t.status[step.status]}: </span>{newsMessage(step.label, lang)}</li>)}</ol>{row.result && !row.lastError && <button type="button" className="secondary-button" onClick={() => void api.openApps("news").catch(e => setError(e.message))}>{lang === "zh" ? "打开新闻编辑器" : "Open News Editor"}</button>}{row.result && <p className="news-detail">{newsMessage(row.result, lang)}</p>}</section>}<RunHistory openTask={openTask} id={row.id} lang={lang}/></article>;
    })}</div>}
  </main>;
}
