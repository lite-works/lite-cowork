import {useEffect,useState} from "react";
import {request} from "./api";
import type {Task,Workspace} from "./types";
export type Recipe={id:string;taskId:string;version:number;workspace:string;name:string;prompt:string;enabled:boolean;params?:Record<string,string>};
export function Recipes({requested,workspace,source,folders,zh,useDraft,schedule}:{
  requested:string;workspace:string;source?:Task;folders:Workspace[];zh:boolean;
  useDraft:(workspace:string,prompt:string)=>void;schedule:(item:Recipe)=>void;
}){
  const t=(cn:string,en:string)=>zh?cn:en;
  const [rows,setRows]=useState<Recipe[]>([]);
  const [editing,edit]=useState(!!source);
  const [name,setName]=useState("");
  const [prompt,setPrompt]=useState(source?.prompt??"");
  const [selected,select]=useState<Recipe>();
  const [revision,revise]=useState<Recipe>();
  const [versions,history]=useState<Recipe[]>([]);
  const taskId=revision?.taskId??source?.id;
  function change(r:Recipe){
    revise(r); setName(r.name); setPrompt(r.prompt); edit(true); review(false); fail("");
  }
  async function previous(r:Recipe){
    wait(true);fail("");
    try{
      const data=await request<{recipes:Recipe[]}>("/api/recipes/"+encodeURIComponent(r.id)+"/versions");
      history(data.recipes.filter(item=>item.version<r.version));
    }catch(e){fail(String(e))}finally{wait(false)}
  }
  const [params,fill]=useState<Record<string,string>>({});
  const [error,fail]=useState("");
  const [busy,wait]=useState(false);
  const [reviewed,review]=useState(false);
  const update=()=>request<{recipes:Recipe[]}>("/api/recipes").then(data=>setRows(data.recipes??[]));
  useEffect(()=>{
    let live=true;
    void request<{recipes:Recipe[]}>("/api/recipes").then(data=>{
      if(!live)return;
      const list=data.recipes??[];
      setRows(list);
      if(!requested)return;
      const matches=list.filter(r=>r.enabled && r.workspace===workspace && r.name.toLowerCase()===requested.toLowerCase());
      if(matches.length===1)select(matches[0]);
      else fail(t("当前工作区没有唯一匹配的可用技能，请从列表中选择。","No unique enabled skill in this workspace. Choose one below."));
    }).catch(e=>{if(live)fail(String(e))});
    return ()=>{live=false};
  },[requested,workspace]);
  const keys=Array.from(new Set(Array.from((selected?.prompt??"").matchAll(/\{\{([^{}]+)\}\}/g),m=>m[1])));
  const result=selected?.prompt.replace(/\{\{([^{}]+)\}\}/g,(_,key)=>(typeof params[key]==="string" && params[key].trim())||"")??"";
  async function post(path:string,data:object){
    if(busy)return;
    wait(true);fail("");
    try{
      await request(path,{method:"POST",body:JSON.stringify(data)});
      edit(false);select(undefined);review(false);await update();
    }catch(e){fail(String(e))}finally{wait(false)}
  }
  return <div className="recipe-panel">
    {!editing && !selected && <small>{t("在工作模式输入「运行技能」加技能名称，即可先预览再使用。","In Work mode, type “Run skill” followed by its name to preview it.")}</small>}
    {error && <p role="alert">{error}</p>}
    {editing && taskId ? <form onSubmit={e=>{e.preventDefault();if(reviewed)void post("/api/recipes",{taskId,name:name.trim(),prompt:prompt.trim()})}}>
      {revision && <small>{t("以此版本为基础另存新版本，已绑定的定时任务保持原版本。","Save a new version. Existing schedules stay pinned.")} · v{revision.version}</small>}
      <label>{t("技能名称","Skill name")}<input required maxLength={80} value={name} onChange={e=>{setName(e.target.value);review(false)}}/></label>
      <label>{t("工作步骤与验收标准","Steps and acceptance criteria")}
        <textarea required rows={7} value={prompt} onChange={e=>{setPrompt(e.target.value);review(false)}}/>
      </label>
      <small>{t("用 {{月份}} 这样的参数代替变化的内容。保存前请移除密钥、客户信息和一次性指令。","Use parameters like {{month}}. Remove credentials, customer data and one-time instructions before saving.")}</small>
      <label><input type="checkbox" checked={reviewed} onChange={e=>review(e.target.checked)}/> {t("已核对内容。下次运行需要重新授权。","Reviewed. Each run needs its own permissions.")}</label>
      <button className="primary-button" disabled={busy||!reviewed||!name.trim()||!prompt.trim()}>{t("保存技能","Save skill")}</button>
    </form> : selected ? <>
      <button className="secondary-button" onClick={()=>select(undefined)}>{t("返回","Back")}</button>
      <strong>{selected.name} · v{selected.version}</strong>
      <button className="secondary-button" disabled={busy} onClick={()=>change(selected)}>{t("编辑并另存新版本","Edit as new version")}</button>
      {selected.version>1 && <button className="secondary-button" disabled={busy} onClick={()=>void previous(selected)}>{t("查看旧版本","Version history")}</button>}
      {versions.map(item=><details key={item.version}><summary>{item.name} · v{item.version}</summary>
        <pre>{item.prompt}</pre><button className="secondary-button" onClick={()=>change(item)}>{t("用这个版本重新编辑","Restore as new draft")}</button></details>)}
      {keys.map(k=><label key={k}>{k}<input value={typeof params[k]==="string"?params[k]:""} onChange={e=>fill({...params,[k]:e.target.value})}/></label>)}
      <pre>{result}</pre>
      <small>{t("工作区","Workspace")} · {folders.find(f=>f.id===selected.workspace)?.name}</small>
      <button className="primary-button" disabled={keys.some(k=>typeof params[k]!=="string" || !params[k].trim())} onClick={()=>useDraft(selected.workspace,result)}>{t("放入任务草稿","Insert into work draft")}</button>
      <button className="secondary-button" disabled={keys.some(k=>typeof params[k]!=="string" || !params[k].trim())} onClick={()=>schedule({...selected,prompt:result,params})}>{t("设置定时任务","Schedule")}</button>
    </> : <>
      {!rows.length&&!error&&<p>{t("在已完成的工作中点「保存为技能」，核对步骤后就可以重复使用。","Choose Save as skill on a completed task to review and reuse its steps.")}</p>}
      {rows.map(r=>{
        const folder=folders.find(f=>f.id===r.workspace);
        return <article key={r.id+"-"+r.version}>
          <strong>{r.name} · v{r.version}</strong>
          <small>{folder?.name??t("工作区不可用","Workspace unavailable")}</small>
          <button className="secondary-button" disabled={busy||!r.enabled||!folder} onClick={()=>{fail("");select(r);history([]);fill(Object.create(null))}}>{t("预览与使用","Preview and use")}</button>
          <button className="secondary-button" disabled={busy} onClick={()=>void post("/api/recipes/"+encodeURIComponent(r.id)+"/toggle",{})}>{r.enabled?t("停用","Disable"):t("启用","Enable")}</button>
        </article>
      })}
    </>}
  </div>
}
