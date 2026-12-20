import {useEffect, useRef, useState} from "react";
import {api} from "./api";
import {enginesForProvider, normalizeProviderConfig} from "./provider";
import type {Workspace} from "./types";

type Engine = "claude" | "codex";
export type StartTask = (prompt:string, files:File[], workspace:Workspace, engine:Engine)=>Promise<void>;

export function WorkspaceTask({files, initial, zh, start, close}:{
  files:File[]; initial:string; zh:boolean; start:StartTask; close:()=>void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, select] = useState(files);
  const [question, ask] = useState(initial);
  const [folders, setFolders] = useState<Workspace[]>([]);
  const [folder, choose] = useState("");
  const [engines, setEngines] = useState<Engine[]>([]);
  const [engine, setEngine] = useState<Engine>("codex");
  const [waiting, wait] = useState(false);
  const [error, fail] = useState("");
  const current = folders.find(f=>f.id===folder);
  useEffect(()=>{
    dialog.current?.showModal();
    let active=true;
    api.state().then(state=>{
      if(!active) return;
      const list=state.workspaces;
      if(!list.length) throw Error(zh?"请先在 Lite Cowork 添加工作区":"Add a workspace in Lite Cowork first.");
      setFolders(list);
      choose((list.find(f=>f.id===localStorage.getItem("lile-workspace")) || list[0]).id);
      const allowed=enginesForProvider(normalizeProviderConfig(state.settings?.config ?? state.settings).provider);
      setEngines(allowed);
      setEngine(allowed.find(e=>e===localStorage.getItem("lile-engine")) || allowed[0]);
    }).catch(e=>{if(active) fail(String(e))});
    return ()=>{active=false};
  },[zh]);
  async function submit(){
    if(!current || waiting || !selected.length || !question.trim()) return;
    wait(true);
    fail("");
    try {
      await start(question.trim(),files.filter(f=>selected.includes(f)),current,engine);
      close();
    } catch(e) { fail(e instanceof Error?e.message:String(e)); wait(false); }
  }
  return <dialog ref={dialog} className="report-preview combined" onCancel={e=>waiting?e.preventDefault():close()}>
    <header><strong>Lite Cowork · {selected.length}/{files.length}</strong>
      <button disabled={waiting} onClick={close}>{zh?"关闭":"Close"}</button></header>
    <div className="report-selection">{files.map(f=><label key={f.name} style={{display:"block",marginBlock:8,overflowWrap:"anywhere"}}>
      <input type="checkbox" disabled={waiting} checked={selected.includes(f)}
        onChange={e=>select(e.target.checked?[...selected,f]:selected.filter(x=>x!==f))}/> {f.name} · {Math.ceil(f.size/1024)} KiB
    </label>)}</div>
    <header>
      <select aria-label={zh?"工作区":"Workspace"} style={{maxWidth:"100%"}} disabled={waiting} value={folder} onChange={e=>choose(e.target.value)}>
        {folders.map(f=><option key={f.id} value={f.id}>{f.path||f.name}</option>)}
      </select>
      <select aria-label={zh?"代理":"Agent"} value={engine} disabled={waiting} onChange={e=>setEngine(e.target.value as Engine)}>
        {engines.map(e=><option key={e} value={e}>{e==="claude"?"Claude Code":"Codex"}</option>)}
      </select>
    </header>
    <small>{zh?"代理可读取工作区和勾选的完整原件，并将相关内容发送至已配置的 AI 服务。不会自动导入库存或下单。":"The agent can read the workspace and selected originals and share relevant data with your AI provider. No automatic inventory import or order placement."}</small>
    {error && <p role="alert">{error}</p>}
    <header><input autoFocus disabled={waiting} value={question} placeholder={zh?"描述任务":"Describe the task"} onChange={e=>ask(e.target.value)}
      onKeyDown={e=>{if(e.key==="Enter" && !e.nativeEvent.isComposing && !e.repeat) void submit()}}/>
      <button disabled={waiting||!current||!selected.length||!question.trim()} onClick={submit}>{waiting?"…":zh?"交给 Cowork":"Run in Cowork"}</button></header>
  </dialog>
}
