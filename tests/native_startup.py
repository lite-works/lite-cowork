from __future__ import annotations
import argparse, ctypes, json, math, os, shutil, statistics, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path
from ctypes import wintypes

from core_host import local_bearer, reserve_port, start_host, stop_host, wait_ready

ROOT = Path(__file__).resolve().parents[1]
BROWSER_SOURCE = ROOT / "installer" / "browser" / "Browser.cs"
BROWSER_MANIFEST = ROOT / "installer" / "browser" / "app.manifest"
BROWSER_ICON = ROOT / "installer" / "lile.ico"
BROWSER_ICON_RESOURCE = "LileBrowser.lile.ico"
BROWSER_DEPS = ROOT / "build" / "browser"

MEASURE_METHOD = r'''
        public async Task RunNativeStartupMeasureAsync(string reportPath, string screenshotPath, string readyPath)
        {
            SmokeExitCode = 1;
            var timer = Stopwatch.StartNew();
            try
            {
                await StartAsync(initialAddress);
                BrowserTab tab = await WaitForTab(v => v.Kind == ViewKind.App, 30000);
                if (!await WaitForFirstNavigation(tab) || tab.View.CoreWebView2 == null)
                    throw new InvalidOperationException("native app navigation did not complete");
                string observed = null;
                int elapsed = 0;
                while (elapsed < 30000)
                {
                    observed = await tab.View.CoreWebView2.ExecuteScriptAsync(
                        "(function(){var b=document.querySelector('[data-testid=open-native-file]'); var r=b?b.getBoundingClientRect():null,s=b?getComputedStyle(b):null; return {found:!!b,readyState:document.readyState,title:document.title,url:location.href,text:(b?(b.innerText||'').trim():''),bodyText:(document.body.innerText||'').slice(0,1200),disabled:b?b.disabled:null,width:r?r.width:0,height:r?r.height:0,display:s?s.display:'',visibility:s?s.visibility:'',opacity:s?s.opacity:'',viewportWidth:innerWidth,viewportHeight:innerHeight,lang:document.documentElement.lang}})()");
                    if (!string.IsNullOrWhiteSpace(observed) && observed.IndexOf("\"found\":true", StringComparison.Ordinal) >= 0) break;
                    await Task.Delay(50); elapsed += 50;
                }
                if (string.IsNullOrWhiteSpace(observed) || observed.IndexOf("\"found\":true", StringComparison.Ordinal) < 0)
                    throw new TimeoutException("Open file action not found; last document state=" + observed);
                timer.Stop();
                string json = "{\"ok\":true,\"elapsedMs\":" + timer.ElapsedMilliseconds + ",\"renderedAction\":" + observed + "}";
                File.WriteAllText(readyPath, json);
                using (var stream = new MemoryStream())
                {
                    await tab.View.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
                    File.WriteAllBytes(screenshotPath, stream.ToArray());
                }
                json = "{\"ok\":true,\"elapsedMs\":" + timer.ElapsedMilliseconds + ",\"renderedAction\":" + observed + "}";
                File.WriteAllText(reportPath, json);
                SmokeExitCode = 0;
            }
            catch (Exception ex)
            {
                File.WriteAllText(reportPath, "{\"ok\":false,\"error\":" + Quote(ex.ToString()) + "}");
                SmokeExitCode = 1;
            }
            finally { Close(); Application.ExitThread(); }
        }
'''


def instrumented_source() -> str:
    source = BROWSER_SOURCE.read_text(encoding="utf-8")
    marker = "        public async Task RunSelfTestAsync(string externalUrl, string nextUrl, string reportPath)"
    if source.count(marker) != 1:
        raise RuntimeError("Browser.cs instrumentation anchor changed")
    source = source.replace(marker, MEASURE_METHOD + "\n" + marker)
    marker = '            if (args.Length == 5 && args[0] == "--self-test")'
    branch = r'''
            if (args.Length == 5 && args[0] == "--measure-native")
            {
                Uri appUri;
                if (!MainForm.TryParseInitial(true, args[1], out appUri)) return 2;
                MainForm measureForm = new MainForm(true, appUri.AbsoluteUri, true);
                measureForm.ShowInTaskbar = false;
                measureForm.StartPosition = FormStartPosition.Manual;
                measureForm.Location = new System.Drawing.Point(-32000, -32000);
                measureForm.FormBorderStyle = FormBorderStyle.None;
                measureForm.Opacity = 0;
                measureForm.Shown += async delegate { await measureForm.RunNativeStartupMeasureAsync(args[2], args[3], args[4]); };
                Application.Run(measureForm);
                return measureForm.SmokeExitCode;
            }
'''
    if source.count(marker) != 1:
        raise RuntimeError("Program instrumentation anchor changed")
    return source.replace(marker, branch + marker)


def build_temp_browser(temp: Path) -> Path:
    compiler = Path(r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe")
    core = BROWSER_DEPS / "Microsoft.Web.WebView2.Core.dll"
    winforms = BROWSER_DEPS / "Microsoft.Web.WebView2.WinForms.dll"
    loader = BROWSER_DEPS / "WebView2Loader.dll"
    missing = [str(p) for p in (compiler, core, winforms, loader, BROWSER_MANIFEST, BROWSER_ICON) if not p.is_file()]
    if missing:
        raise RuntimeError("missing cached native browser build dependency: " + ", ".join(missing))
    source = temp / "Browser.measure.cs"
    source.write_text(instrumented_source(), encoding="utf-8")
    exe = temp / "lile-browser-measure.exe"
    cp = subprocess.run([str(compiler), "/nologo", "/target:winexe", "/platform:x64",
                         f"/win32icon:{BROWSER_ICON}", f"/win32manifest:{BROWSER_MANIFEST}",
                         f"/resource:{BROWSER_ICON},{BROWSER_ICON_RESOURCE}",
                         f"/out:{exe}", f"/reference:{core}", f"/reference:{winforms}", str(source)],
                        capture_output=True, text=True, timeout=60)
    if cp.returncode:
        raise RuntimeError("temporary browser compile failed: " + cp.stdout + cp.stderr)
    for dep in (core, winforms, loader): shutil.copy2(dep, temp / dep.name)
    return exe


def visible_windows(pid: int) -> list[str]:
    found: list[str] = []
    enum = ctypes.windll.user32.EnumWindows
    is_visible = ctypes.windll.user32.IsWindowVisible
    get_pid = ctypes.windll.user32.GetWindowThreadProcessId
    get_text = ctypes.windll.user32.GetWindowTextW
    get_rect = ctypes.windll.user32.GetWindowRect
    screen = ctypes.windll.user32.GetSystemMetrics
    left, top = screen(76), screen(77)
    right, bottom = left + screen(78), top + screen(79)
    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def callback(hwnd, _):
        owner = wintypes.DWORD()
        get_pid(hwnd, ctypes.byref(owner))
        if owner.value == pid and is_visible(hwnd):
            rect = wintypes.RECT()
            if get_rect(hwnd, ctypes.byref(rect)) and rect.right > left and rect.left < right and rect.bottom > top and rect.top < bottom:
                buf = ctypes.create_unicode_buffer(512)
                get_text(hwnd, buf, len(buf))
                found.append(buf.value or "(untitled window)")
        return True
    enum(callback, 0)
    return found


def process_tree_rss(pid: int) -> dict:
    import psutil

    try:
        root = psutil.Process(pid)
        processes = [root, *root.children(recursive=True)]
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        processes = []
    rows = []
    for process in processes:
        try:
            rows.append({"pid": process.pid, "name": process.name(), "rssBytes": process.memory_info().rss})
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue
    return {"processCount": len(rows), "rssBytes": sum(row["rssBytes"] for row in rows), "processes": rows}


def profile_size(profile: Path) -> dict:
    total = files = 0
    for directory, _, names in os.walk(profile):
        for name in names:
            try:
                total += (Path(directory) / name).stat().st_size
                files += 1
            except OSError:
                continue
    return {"bytes": total, "files": files}


def run_browser(exe: Path, url: str, profile: Path, report: Path, screenshot: Path, *, host_pid: int | None = None, measure_resources: bool = False, timeout: float = 45) -> dict:
    env = os.environ.copy()
    env["LILE_BROWSER_DATA_DIR"] = str(profile)
    profile.mkdir(parents=True, exist_ok=True)
    report.parent.mkdir(parents=True, exist_ok=True)
    ready = report.with_name(report.stem + ".ready.json")
    report.unlink(missing_ok=True)
    screenshot.unlink(missing_ok=True)
    ready.unlink(missing_ok=True)
    start = time.perf_counter()
    proc = subprocess.Popen([str(exe), "--measure-native", url, str(report), str(screenshot), str(ready)], cwd=exe.parent,
                            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    end = time.monotonic() + timeout
    visible: list[str] = []
    ready_seen = None
    resource_sample = None
    while proc.poll() is None and time.monotonic() < end:
        visible.extend(visible_windows(proc.pid))
        if ready_seen is None and ready.is_file():
            ready_seen = time.perf_counter()
            if measure_resources:
                if host_pid is None:
                    raise ValueError("host_pid is required when resource measurement is enabled")
                sampled = time.perf_counter()
                resource_sample = {
                    "sampledAfterReadyMs": round((sampled - ready_seen) * 1000, 3),
                    "browserProcessTree": process_tree_rss(proc.pid),
                    "hostProcessTree": process_tree_rss(host_pid),
                }
        time.sleep(.010)
    if proc.poll() is None:
        proc.kill(); proc.wait(5)
        raise TimeoutError(f"native browser measurement timed out: {report}")
    wall = (time.perf_counter() - start) * 1000
    if proc.returncode or not report.exists() or ready_seen is None:
        raise RuntimeError(f"native browser returned {proc.returncode}; report={report.read_text(errors='replace') if report.exists() else 'missing'}")
    details = json.loads(report.read_text(encoding="utf-8"))
    if not details.get("ok"):
        raise RuntimeError(details.get("error", "native startup check failed"))
    action = details.get("renderedAction")
    if (not isinstance(action, dict) or action.get("disabled")
            or action.get("width", 0) <= 0 or action.get("height", 0) <= 0
            or action.get("display") == "none" or action.get("visibility") != "visible"
            or float(action.get("opacity", 0)) <= 0):
        raise RuntimeError(f"Open file action is not rendered and enabled: {action!r}")
    if not screenshot.is_file() or screenshot.stat().st_size < 1000:
        raise RuntimeError("WebView2 did not produce a non-empty render capture")
    windows = sorted(set(visible))
    details.update({"renderWallMs": round((ready_seen - start) * 1000, 1), "processWallMs": round(wall, 1), "visibleWindowsObserved": windows, "screenshot": str(screenshot)})
    if resource_sample is not None:
        resource_sample["profileCache"] = profile_size(profile)
        details["resourceSample"] = resource_sample
    return details


def start_local(exe: Path, work: Path, label: str):
    data, log = work / f"host-{label}", work / f"host-{label}.log"
    port = reserve_port()
    process = start_host(exe, data, port, log)
    base_url = f"http://127.0.0.1:{port}"
    try: wait_ready(base_url + "/", process, data)
    except BaseException:
        stop_host(process); raise
    return process, data, base_url, time.perf_counter()


def native_url(base_url: str, data_dir: Path) -> str:
    request = urllib.request.Request(base_url + "/api/bootstrap", data=b"{}", method="POST",
        headers={"Authorization": "Bearer " + local_bearer(data_dir), "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=5) as response:
        token = json.loads(response.read().decode("utf-8"))["token"]
    return base_url + "/api/desktop#local=" + token


def main() -> int:
    parser = argparse.ArgumentParser(description="Measure hidden native WebView2 startup to the rendered Open file action.")
    parser.add_argument("--exe", type=Path, required=True, help="built Lile core executable")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "build" / "native-startup")
    parser.add_argument("--warm-samples", type=int, default=10)
    parser.add_argument("--cold-samples", type=int, default=3)
    args = parser.parse_args()
    if os.name != "nt": raise SystemExit("native WebView2 startup measurements require Windows")
    core = args.exe.resolve()
    if not core.is_file(): raise SystemExit(f"core executable not found: {core}")
    output = args.output_dir.resolve(); output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lile-native-startup-", ignore_cleanup_errors=True) as temp_dir:
        temp = Path(temp_dir)
        (temp / "browser").mkdir()
        browser = build_temp_browser(temp / "browser")
        rows = []
        for i in range(args.cold_samples):
            host = None
            began = time.perf_counter()
            try:
                host, data, base_url, host_ready = start_local(core, temp / f"cold-{i+1}", f"cold-{i+1}")
                url = native_url(base_url, data)
                profile = temp / f"profile-cold-{i+1}"
                result = run_browser(browser, url, profile, output / f"cold-{i+1}.json", output / f"cold-{i+1}.png", host_pid=host.pid, measure_resources=i == 0)
                result["coldCombinedMs"] = round((host_ready - began)*1000 + result["renderWallMs"], 1)
                result["hostReadyMs"] = round((host_ready - began)*1000, 1)
                result["profile"] = "new per sample"
                rows.append({"kind":"cold", **result})
            finally:
                if host: stop_host(host)
        host, data, base_url, host_ready = start_local(core, temp / "warm", "warm")
        try:
            profile = temp / "profile-warm"
            for i in range(args.warm_samples):
                url = native_url(base_url, data)
                result = run_browser(browser, url, profile, output / f"warm-{i+1:02d}.json", output / f"warm-{i+1:02d}.png", host_pid=host.pid, measure_resources=i == 0)
                result["profile"] = "reused"
                rows.append({"kind":"warm", **result})
        finally: stop_host(host)
        cold = sorted(x["coldCombinedMs"] for x in rows if x["kind"] == "cold")
        cold_p95 = cold[math.ceil(len(cold)*.95)-1] if cold else None
        warm = sorted(x["renderWallMs"] for x in rows if x["kind"] == "warm")
        p95 = warm[max(0, math.ceil(len(warm)*.95)-1)] if warm else None
        cold_median = statistics.median(x["coldCombinedMs"] for x in rows if x["kind"] == "cold") if args.cold_samples else None
        summary = {"coreExe":str(core), "browser":"temporary source-instrumented copy of installer/browser/Browser.cs", "hiddenWindowMethod":"zero opacity, offscreen at -32000,-32000, no taskbar; onscreen top-level windows monitored; child WebView2 DOM and CapturePreview verified", "coldSamples":args.cold_samples, "warmSamples":args.warm_samples, "warmP95Ms":p95, "targetsMs":{"cold":3000,"warmP95":1500}, "coldCombinedP95Ms":cold_p95, "coldCombinedMedianMs":cold_median, "targetResults":{"coldP95Pass":cold_p95 is not None and cold_p95 <= 3000,"warmP95Pass":p95 is not None and p95 <= 1500,"noOnscreenWindowObserved":all(not x["visibleWindowsObserved"] for x in rows)}, "samples":rows}
        summary_path=output / "summary.json"; summary_path.write_text(json.dumps(summary,indent=2),encoding="utf-8")
        print(json.dumps(summary,indent=2))
        return 0 if all(not x["visibleWindowsObserved"] for x in rows) else 3

if __name__ == "__main__": raise SystemExit(main())
