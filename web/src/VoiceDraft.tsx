import { useEffect, useRef, useState } from "react";
import { host } from "./WindowBar";

export function useVoiceShortcut() {
  const [shortcut,setShortcut]=useState(()=>localStorage.getItem("lc-voice-key")==="v"?"v":"space");
  const register=shortcut==="v"?"lc:voice-on-v":"lc:voice-on";
  const [enabled,setEnabled]=useState(false);
  const [available,setAvailable]=useState(false);
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    if (!host || window.top!==window) return;
    const listener=(event:Event)=>{
      const value=(event as MessageEvent).data;
      if(value==="lc:normal" || value==="lc:maximized") {
        setAvailable(true);
        if(localStorage.getItem("lc-voice")==="on" && !enabled) host?.postMessage(register);
      }
      if(value==="lc:off") { setAvailable(false);setEnabled(false); }
      if(value==="lc:voice-enabled"||value==="lc:voice-disabled"||value==="lc:voice-error"){
        setFailed(value==="lc:voice-error");
        setEnabled(value==="lc:voice-enabled");
        localStorage.setItem("lc-voice",value==="lc:voice-enabled"?"on":"off");
      }
    };
    host.addEventListener("message",listener);
    return ()=>host?.removeEventListener("message",listener);
  },[enabled,register]);
  return {available,failed,enabled,shortcut,choose:(key:string)=>{
    if(enabled)return;
    localStorage.setItem("lc-voice-key",key);
    setShortcut(key);
    setFailed(false);
  },toggle:()=>host?.postMessage(enabled?"lc:voice-off":register)};
}

export function VoiceDraft({zh,folder,blocked,insert}:{
  zh:boolean;folder?:string;blocked:boolean;insert:(text:string)=>void
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const field=useRef<HTMLTextAreaElement>(null);
  const [draft,setDraft]=useState("");
  useEffect(()=>{
    if(!host) return;
    const receive=(event:Event)=>{
      if((event as MessageEvent).data!=="lc:dictate" || blocked || !dialog.current || document.querySelector("dialog[open]"))return;
      dialog.current.showModal();
      const deadline=performance.now()+1000;
      function focusDraft(){
        if(!dialog.current?.open || !field.current)return;
        field.current.focus();
        if(document.activeElement===field.current && document.hasFocus())host?.postMessage("lc:focused");
        else if(performance.now()<deadline)requestAnimationFrame(focusDraft);
      }
      requestAnimationFrame(focusDraft);
    };
    host.addEventListener("message",receive);
    return ()=>host?.removeEventListener("message",receive);
  },[blocked]);
  return <dialog data-voice-composer="hotkey" className="delivery-list voice-draft" ref={dialog} onClose={()=>setDraft("")}>
    <strong>{zh?"语音草稿":"Voice draft"}</strong>
    <p>{folder || (zh?"未选择工作区":"No workspace selected")}</p>
    <textarea data-voice-draft="" ref={field} rows={5} value={draft} onChange={e=>setDraft(e.target.value)}
      aria-label={zh?"听写内容":"Dictation"} placeholder={zh?"请说话，或直接输入文字":"Speak or type here"}/>
    <p>{zh?"Windows 使用在线语音识别。核对后添加到输入框，发送前仍可修改。":"Windows uses online speech recognition. Check the text before adding it to your draft."}</p>
    <button className="secondary-button" onClick={()=>dialog.current?.close()}>{zh?"取消":"Cancel"}</button>
    <button className="primary-button" disabled={!draft.trim() || blocked} onClick={()=>{
      dialog.current?.close();insert(draft.trim());
    }}>{zh?"添加到输入框":"Add to draft"}</button>
  </dialog>
}
