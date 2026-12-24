import { useEffect, useRef, useState } from "react";
import { Files, X } from "lucide-react";
import type { Task, Workspace } from "./types";
import "./deliveries.css";

export function Deliveries({zh,tasks,folders,open}:{
  zh:boolean;tasks:Task[];folders:Workspace[];open:(task:Task)=>boolean
}) {
  const ref=useRef<HTMLDialogElement>(null);
  const opener=useRef<HTMLButtonElement>(null);
  const [query,setQuery]=useState("");
  const [isOpen,setIsOpen]=useState(false);
  const t=(cn:string,en:string)=>zh?cn:en;
  useEffect(()=>{
    const dialog=ref.current;
    if(!dialog)return;
    if(isOpen&&!dialog.open)dialog.showModal();
    else if(!isOpen&&dialog.open)dialog.close();
  },[isOpen]);
  const closeDialog=()=>{
    const dialog=ref.current;
    if(!dialog)return;
    setIsOpen(false);
    dialog.close();
    // Keep the visible close control reliable in embedded WebViews that leave
    // the reflected open flag set after a synthetic semantic activation.
    if(dialog.open)dialog.open=false;
    requestAnimationFrame(()=>opener.current?.focus({preventScroll:true}));
  };
  const labels={
    queued:t("排队中","Queued"),running:t("执行中","Running"),
    applied:t("已写回","Written"),error:t("失败","Failed"),
    rejected:t("已放弃","Rejected"),cancelled:t("已停止","Stopped"),
    done:t("待应用","Review")
  };
  const items=tasks.filter(task=>!task.chatOnly && task.intent!=="ask").map(task=>{
    const folder=folders.find(w=>w.id===task.workspace);
    const date=new Date(task.created).toLocaleString();
    const paths=task.changes.map(c=>c.path);
    const label=task.status==="done"&&!paths.length?t("已完成","Completed"):labels[task.status];
    return {task,folder,date,paths,label};
  }).filter(({task,folder,date,paths,label})=>
    [task.prompt,folder?.name,folder?.path,date,task.created,...paths,label].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <button ref={opener} type="button" className="nav-row" data-testid="nav-deliveries" onClick={()=>{setQuery("");setIsOpen(true)}}>
      <Files size={16}/>{t("成果中心","Deliveries")}
    </button>
    <dialog className="delivery-list" ref={ref} aria-label={t("成果中心","Deliveries")} onClose={()=>setIsOpen(false)}>
      <header><strong>{t("成果中心","Deliveries")}</strong>
        <button type="button" className="icon-button" aria-label={t("关闭","Close")} onClick={closeDialog}><X size={18}/></button>
      </header>
      <input type="search" value={query} onChange={e=>setQuery(e.target.value)}
        aria-label={t("搜索成果","Search deliveries")} placeholder={t("搜索任务原话、文件名、工作区或日期","Search instructions, files, workspace or date")}/>
      <section>
        {!items.length && <p>{query?t("没有匹配的任务","No matches"):t("工作任务和产生的文件会出现在这里。","Work tasks and files will appear here.")}</p>}
        {items.map(({task,folder,date,paths,label})=>
          <button className="delivery-item" key={task.id} disabled={!folder}
            onClick={()=>{if(open(task))ref.current?.close()}}>
            <small><b>{label}</b> · {folder?.name??t("工作区不可用","Workspace unavailable")} · {date}</small>
            <strong>{task.prompt}</strong>
            {task.error && <span>{task.error}</span>}
            {paths.length>0 && <span>{paths.length} {t("项更改","changes")} · {paths.slice(0,3).join(" · ")}{paths.length>3?" …":""}</span>}
          </button>)}
      </section>
    </dialog>
  </>
}
