#!/usr/bin/env python3
"""Sample Windows process trees over time, enforcing time and resource budgets."""
import argparse, csv, json, subprocess, sys, time
from datetime import datetime, timezone
from pathlib import Path

def snapshot():
    if sys.platform != "win32": raise RuntimeError("process tree sampler requires Windows")
    code = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress"
    p=subprocess.run(["powershell.exe","-NoProfile","-NonInteractive","-Command",code],capture_output=True,text=True,timeout=20)
    if p.returncode: raise RuntimeError(p.stderr.strip() or "CIM process query failed")
    raw=json.loads(p.stdout or "[]"); return raw if isinstance(raw,list) else [raw]

def main():
    ap=argparse.ArgumentParser(); ap.add_argument("--pid",type=int,required=True); ap.add_argument("--seconds",type=int,default=300); ap.add_argument("--interval",type=float,default=2); ap.add_argument("--max-mb",type=int,default=2048); ap.add_argument("--max-cpu-seconds",type=float,default=600); ap.add_argument("--output",required=True); a=ap.parse_args()
    if a.seconds<1 or a.seconds>604800 or not 0.2<=a.interval<=60: ap.error("invalid duration/interval budget")
    target=Path(a.output); target.parent.mkdir(parents=True,exist_ok=True); samples=[]; start=time.monotonic(); failure=None
    while time.monotonic()-start<a.seconds:
        procs=snapshot(); byid={int(p["ProcessId"]):p for p in procs}; tree={a.pid}; changed=True
        while changed:
            new={pid for pid,p in byid.items() if int(p.get("ParentProcessId",-1)) in tree}; changed=not new.issubset(tree); tree|=new
        selected=[byid[x] for x in tree if x in byid]
        if a.pid not in byid: failure="target_process_exited"; break
        mem=sum(int(p.get("WorkingSetSize",0)) for p in selected); cpu=sum(int(p.get("KernelModeTime",0))+int(p.get("UserModeTime",0)) for p in selected)/1e7
        delta=max(0,cpu-(samples[-1]["cpu_seconds_cumulative"] if samples else 0))
        samples.append({"utc":datetime.now(timezone.utc).isoformat(),"processes":len(selected),"memory_bytes":mem,"cpu_seconds_cumulative":cpu,"cpu_seconds_interval":delta,"pids":sorted(tree)})
        if mem>a.max_mb*1024**2: failure="memory_budget_exceeded"; break
        if delta>a.max_cpu_seconds: failure="cpu_interval_budget_exceeded"; break
        time.sleep(a.interval)
    target.write_text(json.dumps({"pid":a.pid,"samples":samples,"failure":failure,"elapsed_seconds":round(time.monotonic()-start,2)},indent=2),encoding="utf-8")
    return 1 if failure else 0
if __name__=="__main__": raise SystemExit(main())
