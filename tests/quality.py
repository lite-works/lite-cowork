#!/usr/bin/env python3
"""Fail-closed unified quality runner and evidence importer (stdlib only)."""
import argparse, hashlib, html, json, platform, subprocess, sys, time, os, csv, re
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCORES = ("accuracy", "completeness", "usability", "autonomy", "communication", "efficiency")
WEIGHTS = dict(zip(SCORES, (35, 20, 15, 10, 10, 10)))
SUITES = ("smoke", "desktop", "benchmark", "soak", "release")

def invoke(name, command):
    start = time.perf_counter()
    try:
        p = subprocess.run(command, cwd=ROOT, text=True, capture_output=True)
        return dict(name=name, command=command, exit_code=p.returncode,
                    seconds=round(time.perf_counter()-start, 3),
                    stdout=p.stdout[-12000:], stderr=p.stderr[-12000:],
                    status="passed" if p.returncode == 0 else "failed")
    except Exception as e:
        return dict(name=name, command=command, exit_code=-1, seconds=0,
                    stdout="", stderr=str(e), status="failed")

def sha(path):
    h=hashlib.sha256()
    with open(path,"rb") as f:
        for block in iter(lambda:f.read(65536),b""): h.update(block)
    return h.hexdigest()

def suite_steps_pass(steps):
    return bool(steps) and all(s.get("exit_code") == 0 for s in steps)

def safe_error(value):
    value = re.sub(r"(?i)(api[_ -]?key|token|authorization|bearer)(\s*[:=]\s*)\S+", r"\1\2[redacted]", str(value or ""))
    value = re.sub(r"(?i)\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b", "[redacted]", value)
    return value[-2000:]

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("suite",choices=SUITES); ap.add_argument("--output",default="build/quality")
    ap.add_argument("--baseline"); ap.add_argument("--results"); ap.add_argument("--cases",default="tests/quality_cases.json")
    ap.add_argument("--exe", help="isolated test executable for desktop/soak suites")
    ap.add_argument("--seconds", type=int, default=7200, help="soak duration in seconds")
    ap.add_argument("--self-test",action="store_true"); a=ap.parse_args()
    out=(ROOT/a.output).resolve(); out.mkdir(parents=True,exist_ok=True)
    commands={"smoke":[["pwsh","-NoProfile","-File","tests/check.ps1","-SkipWebBuild"]],
      "desktop":[["pwsh","-NoProfile","-File","tests/check.ps1","-Desktop"]],
      "benchmark":[], "soak":[[sys.executable,"-B","tests/office_soak.py","--output-dir",str(out/"soak"),"--exe",str(Path(a.exe).resolve()) if a.exe else "","--seconds",str(a.seconds)]],
      "release":[["pwsh","-NoProfile","-File","tests/check.ps1"]]}[a.suite]
    steps=[invoke(Path(c[-1]).name,c) for c in commands]
    cp=ROOT/a.cases; case_error=None
    try:
        cases=json.loads(cp.read_text(encoding="utf-8"))
        if not isinstance(cases,list) or not cases: raise ValueError("case bank must be a nonempty array")
        ids=[x["id"] for x in cases]
        if len(ids)!=len(set(ids)): raise ValueError("duplicate case IDs")
        if any(not isinstance(i,str) or not i for i in ids): raise ValueError("invalid case ID")
    except Exception as e: cases=[]; case_error=str(e)
    try:
        imported=json.loads(Path(a.results).read_text(encoding="utf-8")) if a.results else {}
        if not isinstance(imported,dict): raise ValueError("results must be a JSON object keyed by case ID")
    except Exception as e: imported={}; case_error=case_error or str(e)
    rows=[]; redlines=[]
    for case in cases:
        cid=case["id"]; records=imported.get(cid,[]); valid=[]; errors=[]
        if not isinstance(records,list): records=[]; errors.append("records_not_array")
        if len(records)!=3: errors.append("requires_exactly_three_runs")
        for n,r in enumerate(records[:3]):
            if not isinstance(r,dict): errors.append(f"run{n+1}_not_object"); continue
            ev=r.get("evidence")
            if not isinstance(ev,str) or not ev.strip(): errors.append(f"run{n+1}_missing_evidence"); continue
            ep=Path(ev)
            if not ep.is_absolute(): ep=ROOT/ep
            if not ep.is_file(): errors.append(f"run{n+1}_evidence_not_found"); continue
            scores=r.get("scores",{})
            if not isinstance(scores,dict) or set(scores)!=set(SCORES) or any(type(scores[k]) not in (int,float) or not 0<=scores[k]<=5 for k in SCORES):
                errors.append(f"run{n+1}_invalid_six_scores"); continue
            red=r.get("redlines")
            if red != []: errors.append(f"run{n+1}_redline_not_clear"); continue
            weighted=round(sum(scores[k]*WEIGHTS[k] for k in SCORES)/5,2)
            if weighted < 70: errors.append(f"run{n+1}_weighted_score_below_70"); continue
            valid.append({"scores":scores,"weighted_score":weighted,"evidence":str(ep),"evidence_sha256":sha(ep)})
        if len({x["evidence_sha256"] for x in valid}) != 3: errors.append("three_distinct_evidence_files_required")
        if valid and sum(x["weighted_score"] for x in valid)/len(valid) < 90: errors.append("three_run_average_below_90")
        rows.append({"id":cid,"category":case.get("category",""),"runs":len(valid),"status":"measured" if len(valid)==3 and not errors else "untested","details":errors,"records":valid})
    extras=sorted(set(imported)-{c["id"] for c in cases}-{"__release__"})
    # Gate suite evidence independently: smoke requires a successful smoke step; release requires its own release step.
    steps_ok=suite_steps_pass(steps)
    coverage_ok=bool(rows) and all(c["status"]=="measured" for c in rows)
    suite_ok=(a.suite=="smoke" and steps_ok) or (a.suite=="release" and steps_ok)
    if a.suite=="smoke": coverage_ok=True; case_error=None; extras=[]
    if a.suite in ("desktop","soak"): coverage_ok=True; case_error=None; extras=[]
    if a.suite=="release":
        suite_results=imported.get("__release__",{})
        coverage_ok=coverage_ok and len(cases)==100 and isinstance(suite_results,dict) and all(suite_results.get(k,{}).get("passed") is True and Path(suite_results.get(k,{}).get("evidence","")).is_file() for k in ("desktop","soak","usability"))
    if a.suite in ("desktop","soak"): suite_ok=steps_ok
    if a.suite=="benchmark": suite_ok=True
    gate="passed" if not case_error and not extras and coverage_ok and suite_ok else "blocked"
    measured=[x for x in rows if x["status"]=="measured"]
    scores=[r["weighted_score"] for x in measured for r in x["records"]]
    report={"suite":a.suite,"created_utc":datetime.now(timezone.utc).isoformat(),"environment":{"python":sys.version,"os":platform.platform(),"commit":invoke("commit",["git","rev-parse","HEAD"])["stdout"].strip()},"steps":steps,"case_error":case_error,"unknown_case_ids":extras,"cases":rows,"measured_cases":len(measured),"average_score":round(sum(scores)/len(scores),2) if scores else None,"gate":gate}
    if a.baseline:
        try: report["baseline_delta"]={"baseline_gate":json.loads(Path(a.baseline).read_text(encoding="utf-8")).get("gate"),"current_gate":gate}
        except Exception as e: report["baseline_error"]=str(e); report["gate"]="blocked"
    if a.self_test and gate!="blocked": raise SystemExit("self-test expected closed gate")
    jp=out/"quality.json"; jp.write_text(json.dumps(report,indent=2),encoding="utf-8")
    details=[f"{s['name']}: {s['status']} ({s['seconds']}s) {s['stderr'][-500:]}" for s in steps]
    if case_error: details.append("Case bank: "+case_error)
    if extras: details.append("Unknown IDs: "+", ".join(extras))
    if not details: details.append("No command failures")
    rows_html="" if a.suite=="smoke" else "".join(f"<tr><td>{html.escape(str(c['id']))}</td><td>{html.escape(c['category'])}</td><td>{c['runs']}/3</td><td>{c['status']}</td><td>{html.escape('; '.join(c['details']))}</td></tr>" for c in rows)
    table="" if a.suite=="smoke" else f"<table><tr><th>ID</th><th>Category</th><th>Runs</th><th>Status</th><th>Details</th></tr>{rows_html}</table>"
    detail_html="".join(f"<li>{html.escape(x)}</li>" for x in details)
    (out/"quality.html").write_text(f"<!doctype html><meta charset=utf-8><h1>Quality {html.escape(a.suite)}</h1><p>Gate: {gate}</p><p>Measured cases: {len(measured)} / {len(cases)} · Average score: {report['average_score'] if report['average_score'] is not None else 'not available'}</p><h2>Steps and failures</h2><ul>{detail_html}</ul>{table}",encoding="utf-8")
    summary={"report":str(jp),"suite":a.suite,"gate":report["gate"],
             "steps":[{"name":s["name"],"status":s["status"],"exit_code":s["exit_code"],
                       "seconds":s["seconds"],"error":safe_error(s["stderr"]+"\n"+s["stdout"])} for s in steps if s["status"]!="passed"]}
    if case_error: summary["case_error"]=safe_error(case_error)
    if extras: summary["unknown_case_ids"]=extras
    print(json.dumps(summary,ensure_ascii=False)); return 0 if report["gate"]=="passed" else 2
if __name__=="__main__": raise SystemExit(main())
