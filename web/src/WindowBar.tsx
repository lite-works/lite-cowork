import { useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import "./windowBar.css";

type Host = EventTarget & {postMessage: (message: string) => void};
export function getHost(): Host | undefined {
  return (window as Window & {chrome?: {webview?: Host}}).chrome?.webview;
}
export const host = getHost();

export function WindowBar({zh, children}: {zh: boolean; children: ReactNode}) {
  const [frame,setFrame] = useState("");
  const start = useRef<{x:number;y:number} | null>(null);
  useEffect(() => {
    const bridge = getHost();
    if (!bridge || window.top !== window) return;
    const webview = bridge;
    function receive(e: Event) {
      const value = (e as MessageEvent).data;
      if (typeof value === "string") window.dispatchEvent(new CustomEvent("lile-host-message", {detail:value}));
      if (value === "lc:probe") webview.postMessage("lc:ready");
      if (value === "lc:normal" || value === "lc:maximized") setFrame(value);
      if (value === "lc:off") setFrame("");
    }
    bridge.addEventListener("message",receive);
    bridge.postMessage("lc:ready");
    return () => {
      bridge.removeEventListener("message",receive);
      bridge.postMessage("lc:leave");
    };
  },[]);
  const max = frame === "lc:maximized";
  const blank = (target: EventTarget) => frame && target instanceof Element &&
    !target.closest("button,a,input,select,[role=button],.lc-caption");
  return <header className={"topbar" + (frame ? " lc-frame" : "")}
    onMouseDown={e => {
      start.current = e.button === 0 && blank(e.target) ? {x:e.clientX,y:e.clientY} : null;
    }}
    onMouseUp={()=>{start.current=null}}
    onMouseMove={e=>{
      const p=start.current;
      if (!p || !frame || e.buttons !== 1) {start.current=null;return}
      if (Math.abs(e.clientX-p.x)+Math.abs(e.clientY-p.y)>3) {
        start.current=null;getHost()?.postMessage("lc:drag");
      }
    }}
    onDoubleClick={e=>{if(blank(e.target)) getHost()?.postMessage("lc:maximize")}}
    onContextMenu={e=>{if(blank(e.target)){e.preventDefault();getHost()?.postMessage("lc:menu")}}}>
    {children}
    {frame && <div className="lc-caption">
      {([
        ["minimize", zh?"最小化":"Minimize", Minus],
        ["maximize", max ? (zh?"还原":"Restore") : (zh?"最大化":"Maximize"), max?Copy:Square],
        ["close", zh?"关闭":"Close", X],
      ] as const).map(([command,label,Icon])=>
        <button key={command} type="button" title={label} aria-label={label}
          onClick={()=>getHost()?.postMessage("lc:"+command)}>
          <Icon size={command==="maximize"?13:17} strokeWidth={1.6}/>
        </button>)}
    </div>}
  </header>
}
