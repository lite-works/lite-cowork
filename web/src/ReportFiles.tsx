import {useEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {api} from "./api";
import "./reports.css";

export function selectionError(files:File[], zh:boolean){
  if(files.some(f=>/^\.env($|\.)/i.test(f.name))) return zh?"请在设置中加载密钥":"Load credentials in Settings";
  if(files.length>20 || files.reduce((n,f)=>n+f.size,0)>16*1024*1024)
    return zh?"最多 20 个文件，合计 16 MiB":"Up to 20 files, 16 MiB total";
  if(new Set(files.map(f=>f.name.toLowerCase())).size!==files.length)
    return zh?"文件名重复，请重命名":"Rename duplicate files first";
  return "";
}
type Sheet={name:string;rows:string[][]};
type Answered=(question:string,answer:string)=>void;
type Props={answered?:Answered;files:File[];zh:boolean;prompt:string;busy:boolean;remove:(f:File)=>void;open?:File|"all";select:(f?:File|"all")=>void};
export function ReportFiles({files,zh,prompt,busy,remove,open,select,answered}:Props){
  const [last,setLast]=useState<{question:string;answer:string;files:File[]}>();
  const save:Answered=(question,answer)=>{
    if(answered) answered(question,answer);
    else setLast({question,answer,files});
  };
  return <>
    {last && last.files===files && <details open className="report-reply">
      <summary>{last.question}</summary><div>{last.answer}</div>
    </details>}
    <div className="composer-reports">
    {files.map(f=><div className="composer-attachment-chip" key={f.name}>
      <button type="button" title={f.name} onClick={()=>select(f)}>{f.name}</button>
      <button type="button" disabled={busy} aria-label={zh?"移除附件":"Remove attachment"} onClick={()=>remove(f)}>×</button>
    </div>)}
    {files.length>1 && <button type="button" className="report-all" onClick={()=>select("all")}>{zh?"一起分析":"Ask across files"} ({files.length})</button>}
    {open==="all" && createPortal(<Combined files={files} zh={zh} initial={prompt} save={save} close={()=>select()}/>,document.body)}
    {open && open!=="all" && files.includes(open) && createPortal(<Preview key={open.name} file={open} zh={zh} initial={prompt} save={save} close={()=>select()}/>,document.body)}
  </div></>
}
function Preview({file,initial,zh,close,save}:{save:Answered;file:File;initial:string;zh:boolean;close:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const request=useRef<AbortController>();
  const [sheets,setSheets]=useState<Sheet[]>();
  const [index,setIndex]=useState(0);
  const [filter,setFilter]=useState("");
  const [question,setQuestion]=useState(initial);
  const [answer,setAnswer]=useState("");
  const [waiting,setWaiting]=useState(false);
  const [page,setPage]=useState(0);
  useEffect(()=>{
    dialog.current?.showModal();
    const stop=readFile(file,setSheets);
    return ()=>{stop();request.current?.abort()};
  },[file]);
  const sheet=sheets?.[index];
  const needle=filter.trim().toLowerCase();
  const rows=sheet?.rows || [];
  const matches=needle?rows.filter(row=>row.some(cell=>cell.toLowerCase().includes(needle))):rows;
  async function ask(){
    const context=JSON.stringify({sheet:sheet?.name,rows:matches});
    if(new Blob([context]).size>262144) return setAnswer(zh?"请先筛选行，内容超过 256 KiB":"Filter rows first. Content exceeds 256 KiB.");
    const controller=request.current=new AbortController();
    setWaiting(true);setAnswer("");
    try {
      const result=await api.askReport(question,context,controller.signal);
      if(!controller.signal.aborted){setAnswer(result.answer);save(question,result.answer)}
    }
    catch(e){setAnswer(String(e))}
    finally {setWaiting(false)}
  }
  return <dialog ref={dialog} className="report-preview" onCancel={close}>
    <header><strong>{file.name}</strong><button onClick={close}>{zh?"关闭":"Close"}</button></header>
    {!sheets ? (zh?"读取中…":"Reading…") : !sheet ? (zh?"已附加原文件。无法预览此格式或文件过大。":"Original attached. Unsupported format or too large to preview.") : <>
      <header>
        <select disabled={waiting} value={index} onChange={e=>{setIndex(+e.target.value);setPage(0);setFilter("");setAnswer("")}}>
          {sheets.map((s,i)=><option key={i} value={i}>{s.name}</option>)}
        </select>
        <input disabled={waiting} placeholder={zh?"筛选行":"Filter rows"} value={filter} onChange={e=>{setFilter(e.target.value);setPage(0);setAnswer("")}}/>
        <span>{matches.length} / {rows.length} {zh?"行":"rows"}</span>
        <button disabled={!page} onClick={()=>setPage(page-1)}>‹</button>
        <button disabled={(page+1)*50>=matches.length} onClick={()=>setPage(page+1)}>›</button>
      </header>
      <div className="report-data"><table><tbody>{matches.slice(page*50,page*50+50).map((row,i)=><tr key={i}>{row.map((cell,j)=><td key={j}>{cell}</td>)}</tr>)}</tbody></table></div>
      <small>{zh?"仅点击提问时，会将问题和当前工作表全部筛选结果发送到已配置的 AI 服务。":"Asking sends your question and all matching rows from this sheet to your configured AI provider."}</small>
      <header><input disabled={waiting} value={question} placeholder={zh?"询问报表":"Ask about this report"} onChange={e=>setQuestion(e.target.value)}/>
        <button disabled={!matches.length||waiting||!question.trim()} onClick={ask}>{waiting?"…":zh?"发送给 AI":"Ask AI"}</button></header>
      {answer && <pre role="status">{answer}</pre>}
    </>}
  </dialog>
}

function readFile(file:File,done:(tables:Sheet[])=>void){
    const worker=new Worker(new URL("./report.worker.ts",import.meta.url),{type:"module"});
    const timeout=setTimeout(()=>finish([]),20000);
    function finish(tables:Sheet[]){clearTimeout(timeout);worker.terminate();done(tables)}
    worker.onmessage=e=>{
      if(!e.data.xml) return finish(e.data);
      const doc=new DOMParser().parseFromString(e.data.xml,"application/xml");
      const rows=Array.from(doc.getElementsByTagNameNS("*","p"),p=>[p.textContent || ""]).filter(r=>r[0]);
      finish(rows.length?[{name:file.name,rows}]:[]);
    };
    worker.onerror=()=>finish([]);
    if(/\.pdf$/i.test(file.name)){
      let stopped=false;
      let cancel=()=>{};
      void (async()=>{
        const [pdf,src]=await Promise.all([import("pdfjs-dist"),import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
        pdf.GlobalWorkerOptions.workerSrc=src.default;
        const data=await file.arrayBuffer();
        if(stopped) return;
        const job=pdf.getDocument({data,isEvalSupported:false,useWorkerFetch:false});
        cancel=()=>void job.destroy();
        try {
          const doc=await job.promise;
          const pages:Sheet[]=[];
          if(doc.numPages>500) throw Error();
          for(let i=1;i<=doc.numPages;i++){
            const page=await doc.getPage(i);
            const content=await page.getTextContent();
            pages.push({name:String(i),rows:content.items.flatMap(item=>"str" in item && item.str ? [[item.str]]:[])});
          }
          if(!stopped) finish(pages);
        } finally {cancel()}
      })().catch(()=>{if(!stopped) finish([])});
      return ()=>{stopped=true;cancel();clearTimeout(timeout);worker.terminate();};
    }
    worker.postMessage(file);
    return ()=>{clearTimeout(timeout);worker.terminate();};

}

function Combined({files,zh,initial,close,save}:{save:Answered;files:File[];zh:boolean;initial:string;close:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const request=useRef<AbortController>();
  const [parts,setParts]=useState<{file:string;body?:string;error?:string}[]>([]);
  const [question,setQuestion]=useState(initial);
  const [waiting,setWaiting]=useState(false);
  const [answer,setAnswer]=useState("");
  const [excluded,setExcluded]=useState<string[]>([]);
  useEffect(()=>{
    dialog.current?.showModal();
    let stop=()=>{};
    function next(i:number){
      if(i===files.length) return;
      const file=files[i];
      stop=readFile(file,tables=>{
        const body=JSON.stringify({file:file.name,tables});
        const error=!tables.some(t=>t.rows.length) ? (zh?"无法提取文本":"No readable text")
          : new Blob([body]).size>262144 ? (zh?"请单独筛选":"Filter separately") : "";
        setParts(p=>[...p,{file:file.name,body:error?undefined:body,error}]);
        next(i+1);
      });
    }
    next(0);
    return ()=>{stop();request.current?.abort()};
  },[files,zh]);
  const selected=parts.filter(p=>!excluded.includes(p.file));
  const context="["+selected.map(p=>p.body).join(",")+"]";
  const large=new Blob([context]).size>262144;
  const ready=parts.length===files.length && selected.length>0 && selected.every(p=>p.body) && !large && !!question.trim();
  async function ask(){
    if(!ready || waiting) return;
    const controller=request.current=new AbortController();
    setWaiting(true);setAnswer("");
    try {
      const result=await api.askReport(question,context,controller.signal);
      if(!controller.signal.aborted){setAnswer(result.answer);save(question,result.answer)}
    }
    catch(e){setAnswer(String(e))}
    finally {setWaiting(false)}
  }
  return <dialog ref={dialog} className="report-preview combined" onCancel={close}>
    <header><strong>{zh?"一起分析文件":"Ask across files"}</strong><button onClick={close}>{zh?"关闭":"Close"}</button></header>
    {files.map((file,i)=><label key={file.name} style={{display:"block",marginBlock:8,overflowWrap:"anywhere"}}>
      <input type="checkbox" checked={!excluded.includes(file.name)} disabled={waiting} onChange={e=>{
        setExcluded(e.target.checked?excluded.filter(f=>f!==file.name):[...excluded,file.name]);setAnswer("");
      }}/> {file.name} · {parts[i] ? parts[i].error || (zh?"已读取":"Ready") : "…"}
    </label>)}
    <small>{zh?"发送时，所选文件的文件名、所有工作表和可读取的文本将交给已配置的 AI 服务。取消勾选无关或无法读取的文件。":"Asking sends the selected filenames, all sheets and extracted text to your configured AI provider. Uncheck unrelated or unreadable files."}</small>
    {large && <p role="alert">{zh?"超过 256 KiB，请减少勾选或单独筛选。":"Over 256 KiB. Select fewer files or filter individually."}</p>}
    <header><input value={question} disabled={waiting} placeholder={zh?"输入问题":"Ask about these files"} onChange={e=>setQuestion(e.target.value)}/>
      <button disabled={waiting||!ready} onClick={ask}>{waiting?"…":zh?"发送给 AI":"Ask AI"}</button></header>
    {answer && <pre role="status">{answer}</pre>}
  </dialog>
}
