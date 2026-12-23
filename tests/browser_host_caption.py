"""Exercise caption activation and fallback in a real WebView2 host window."""
from __future__ import annotations

import argparse
import http.server
import json
import os
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "installer" / "browser" / "Browser.cs"
ICON = ROOT / "installer" / "lile.ico"
DEPS = ROOT / "build" / "browser-deps" / "microsoft.web.webview2.1.0.4370.26"
CORE = DEPS / "lib" / "net462" / "Microsoft.Web.WebView2.Core.dll"
WINFORMS = DEPS / "lib" / "net462" / "Microsoft.Web.WebView2.WinForms.dll"
LOADER = DEPS / "runtimes" / "win-x64" / "native" / "WebView2Loader.dll"
WS_CAPTION, WS_THICKFRAME, WS_SYSMENU, WS_MINIMIZEBOX, WS_MAXIMIZEBOX = (0x00C00000, 0x00040000, 0x00080000, 0x00020000, 0x00010000)

PROBE = r'''
    internal static class CaptionProbe
    {
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct NativeRect { public int Left, Top, Right, Bottom; }
        [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint="GetWindowLongW")]
        public static extern int GetStyle(System.IntPtr hwnd, int index);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern bool GetWindowRect(System.IntPtr hwnd, out NativeRect rect);
    }
'''

METHOD = r'''
        public async System.Threading.Tasks.Task RunCaptionProbe(string report)
        {
            await StartAsync(appAddress);
            BrowserTab tab = await WaitForTab(v => v.Kind == ViewKind.App, 15000);
            if (!await WaitForFirstNavigation(tab)) throw new InvalidOperationException("fixture navigation failed");
            await tab.View.CoreWebView2.ExecuteScriptAsync("window.chrome.webview.postMessage('lc:ready'); true");
            await System.Threading.Tasks.Task.Delay(500);
            await tab.View.CoreWebView2.ExecuteScriptAsync("window.__voiceReplies=[];window.chrome.webview.addEventListener('message',function(e){if(typeof e.data==='string'&&e.data.indexOf('lc:voice-')===0)window.__voiceReplies.push(e.data)});window.chrome.webview.postMessage('lc:voice-on');true");
            await System.Threading.Tasks.Task.Delay(200);
            string voiceSpace = await tab.View.CoreWebView2.ExecuteScriptAsync("window.__voiceReplies[0]||''");
            await tab.View.CoreWebView2.ExecuteScriptAsync("window.chrome.webview.postMessage('lc:voice-on-v');true");
            await System.Threading.Tasks.Task.Delay(200);
            string voiceV = await tab.View.CoreWebView2.ExecuteScriptAsync("window.__voiceReplies[1]||''");
            await tab.View.CoreWebView2.ExecuteScriptAsync("window.chrome.webview.postMessage('lc:voice-off');true");
            await System.Threading.Tasks.Task.Delay(200);
            string voiceOff = await tab.View.CoreWebView2.ExecuteScriptAsync("window.__voiceReplies[2]||''");
            voiceSpace = voiceSpace.Trim('"', '\''); voiceV = voiceV.Trim('"', '\''); voiceOff = voiceOff.Trim('"', '\'');
            if ((voiceSpace != "lc:voice-enabled" && voiceSpace != "lc:voice-error") || voiceV != "lc:voice-enabled" || voiceOff != "lc:voice-disabled")
                throw new InvalidOperationException("voice opt-in protocol failed: " + voiceSpace + "," + voiceV + "," + voiceOff);
            int ready = CaptionProbe.GetStyle(Handle, -16);
            CaptionProbe.NativeRect rect;
            CaptionProbe.GetWindowRect(Handle, out rect);
            string shot = System.IO.Path.ChangeExtension(report, ".ready.png");
            using (System.Drawing.Bitmap bitmap = new System.Drawing.Bitmap(rect.Right - rect.Left, rect.Bottom - rect.Top))
            using (System.Drawing.Graphics graphics = System.Drawing.Graphics.FromImage(bitmap))
            {
                graphics.CopyFromScreen(rect.Left, rect.Top, 0, 0, bitmap.Size);
                bitmap.Save(shot, System.Drawing.Imaging.ImageFormat.Png);
            }
            await tab.View.CoreWebView2.ExecuteScriptAsync("window.chrome.webview.postMessage('lc:leave'); true");
            await System.Threading.Tasks.Task.Delay(500);
            int leaveFallback = CaptionProbe.GetStyle(Handle, -16);
            CaptionProbe.GetWindowRect(Handle, out rect);
            string fallbackShot = System.IO.Path.ChangeExtension(report, ".fallback.png");
            using (System.Drawing.Bitmap bitmap = new System.Drawing.Bitmap(rect.Right - rect.Left, rect.Bottom - rect.Top))
            using (System.Drawing.Graphics graphics = System.Drawing.Graphics.FromImage(bitmap))
            { graphics.CopyFromScreen(rect.Left, rect.Top, 0, 0, bitmap.Size); bitmap.Save(fallbackShot, System.Drawing.Imaging.ImageFormat.Png); }
            await tab.View.CoreWebView2.ExecuteScriptAsync("window.chrome.webview.postMessage('lc:ready'); true");
            await System.Threading.Tasks.Task.Delay(300);
            await tab.View.CoreWebView2.ExecuteScriptAsync("window.open('https://external.example/qa','_blank'); true");
            await System.Threading.Tasks.Task.Delay(500);
            int fallback = CaptionProbe.GetStyle(Handle, -16);
            bool externalOpened = System.IO.File.ReadAllText(System.Environment.GetEnvironmentVariable("LILE_BROWSER_EXTERNAL_DRYRUN_FILE")).Contains("https://external.example/qa");
            string json = "{\"readyStyle\":" + ready + ",\"fallbackStyle\":" + fallback
                + ",\"leaveFallbackStyle\":" + leaveFallback + ",\"externalOpened\":" + externalOpened.ToString().ToLowerInvariant()
                + ",\"singleTab\":" + (views.Count == 1).ToString().ToLowerInvariant() + ",\"toolbarVisible\":" + toolbar.Visible.ToString().ToLowerInvariant()
                + ",\"readyScreenshot\":\"" + shot.Replace("\\", "\\\\") + "\",\"fallbackScreenshot\":\"" + fallbackShot.Replace("\\", "\\\\") + "\"}";
            System.IO.File.WriteAllText(report, json);
            Close();
        }
'''

BRANCH = r'''
            if (args.Length == 3 && args[0] == "--caption-probe")
            {
                Uri probeUri;
                if (!MainForm.TryParseInitial(true, args[1], out probeUri)) return 2;
                MainForm form = new MainForm(true, probeUri.AbsoluteUri, true);
                form.StartPosition = FormStartPosition.Manual;
                form.Location = new System.Drawing.Point(0, 0);
                form.Size = new System.Drawing.Size(800, 600);
                form.TopMost = true;
                form.Shown += async delegate { try { await form.RunCaptionProbe(args[2]); } catch (Exception ex) { File.WriteAllText(args[2], "{\"error\":\"" + ex.ToString().Replace("\"", "'") + "\"}"); form.Close(); } };
                Application.Run(form);
                return 0;
            }
'''


def instrumented_source() -> str:
    source = SOURCE.read_text(encoding="utf-8")
    for anchor, replacement in (
        ("    internal static class Program", PROBE + "\n    internal static class Program"),
        ("        private void OpenBrowserTab()", METHOD + "\n        private void OpenBrowserTab()"),
        ('            if (args.Length == 5 && args[0] == "--self-test")', BRANCH + '\n            if (args.Length == 5 && args[0] == "--self-test")'),
    ):
        if source.count(anchor) != 1:
            raise RuntimeError("Browser.cs test injection anchor changed: " + anchor)
        source = source.replace(anchor, replacement)
    return source


class Fixture(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<!doctype html><meta charset=utf-8><title>Caption QA</title><body style='margin:0;font:24px sans-serif;background:#eef2f7'><div style='height:64px;background:#19344d;color:white;padding:20px'>Lite Cowork caption host QA</div><p style='padding:20px'>Window control integration fixture</p></body>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *_): pass


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--report", type=Path, default=ROOT / "build" / "browser-caption" / "sample.json")
    args = parser.parse_args()
    if os.name != "nt": raise SystemExit("caption integration test requires Windows")
    compiler = Path(r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe")
    missing = [str(p) for p in (compiler, CORE, WINFORMS, LOADER, ICON) if not p.is_file()]
    if missing: raise RuntimeError("missing cached Windows host build dependency: " + ", ".join(missing))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    args.report.parent.mkdir(parents=True, exist_ok=True)
    try:
        with tempfile.TemporaryDirectory(prefix="lile-caption-qa-", ignore_cleanup_errors=True) as folder:
            temp = Path(folder)
            cs, exe = temp / "Browser.caption.cs", temp / "lile-browser-caption.exe"
            cs.write_text(instrumented_source(), encoding="utf-8")
            built = subprocess.run([str(compiler), "/nologo", "/target:winexe", "/platform:x64", f"/out:{exe}",
                f"/reference:{CORE}", f"/reference:{WINFORMS}", f"/resource:{ICON},LileBrowser.lile.ico", str(cs)],
                capture_output=True, text=True, timeout=120)
            if built.returncode: raise RuntimeError("temporary host compile failed: " + built.stdout + built.stderr)
            for dep in (CORE, WINFORMS, LOADER): shutil.copy2(dep, temp / dep.name)
            env = os.environ.copy(); env["LILE_BROWSER_DATA_DIR"] = str(temp / "profile")
            env["LILE_BROWSER_EXTERNAL_DRYRUN_FILE"] = str(temp / "external-links.log")
            run = subprocess.run([str(exe), "--caption-probe", f"http://127.0.0.1:{server.server_port}/", str(args.report.resolve())],
                cwd=temp, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if not args.report.is_file(): raise RuntimeError(f"native probe produced no report: {run.stdout} {run.stderr}")
        details = json.loads(args.report.read_text(encoding="utf-8"))
        if "error" in details: raise RuntimeError(details["error"])
        ready, fallback = details["readyStyle"], details["fallbackStyle"]
        if ready & WS_CAPTION: raise RuntimeError(f"lc:ready left native caption visible (style=0x{ready:08X})")
        if not ready & WS_THICKFRAME: raise RuntimeError("custom caption lost resize/snap frame style")
        if not details["leaveFallbackStyle"] & WS_CAPTION: raise RuntimeError("lc:leave did not restore the native frame")
        if not details["singleTab"]: raise RuntimeError("external popup created a WebView2 tab")
        if not details["externalOpened"]: raise RuntimeError("external popup was not handed to system Chrome")
        if details["toolbarVisible"]: raise RuntimeError("app mode showed browser navigation chrome")
        if fallback & WS_CAPTION: raise RuntimeError(f"the single app page lost its custom caption (style=0x{fallback:08X})")
        missing_buttons = [name for name, bit in (("thickframe",WS_THICKFRAME),("sysmenu",WS_SYSMENU),("minimize",WS_MINIMIZEBOX),("maximize",WS_MAXIMIZEBOX)) if not fallback & bit]
        if missing_buttons: raise RuntimeError("fallback frame missing " + ", ".join(missing_buttons))
        if not Path(details["readyScreenshot"]).is_file() or not Path(details["fallbackScreenshot"]).is_file(): raise RuntimeError("native host screenshots are missing")
        print(f"PASS: app-only WebView2 host, hidden browser chrome, external popup handed off without a host tab, caption fallback, separate voice opt-ins; screenshots {details['readyScreenshot']} {details['fallbackScreenshot']}")
        return 0
    finally:
        server.shutdown(); server.server_close()


if __name__ == "__main__": raise SystemExit(main())
