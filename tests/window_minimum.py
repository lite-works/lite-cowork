"""Focused native regression check for the Lite Cowork app window minimum.

The app window may not be dragged below a 720x560 logical client floor. The
floor is enforced through WM_GETMINMAXINFO, so this check asks the real window
for its track size instead of trusting a logical property. The probe never
shows the window, never takes focus and never touches user data.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BROWSER_SOURCE = ROOT / "installer" / "browser" / "Browser.cs"
BROWSER_ICON = ROOT / "installer" / "lile.ico"
BROWSER_BUILD = ROOT / "build" / "browser"

LOGICAL_CLIENT_WIDTH = 720
LOGICAL_CLIENT_HEIGHT = 560
BASE_DPI = 96

PROBE_TYPE = r"""
    internal static class WindowMinimumProbe
    {
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct Point { public int X; public int Y; }

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct Rect { public int Left; public int Top; public int Right; public int Bottom; }

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct MinMaxInfo
        {
            public Point Reserved;
            public Point MaxSize;
            public Point MaxPosition;
            public Point MinTrackSize;
            public Point MaxTrackSize;
        }

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetClientRect(IntPtr hwnd, out Rect rect);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern uint GetDpiForWindow(IntPtr hwnd);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Auto)]
        public static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr wparam, ref MinMaxInfo lparam);

        public static MinMaxInfo QueryMinMax(IntPtr hwnd)
        {
            MinMaxInfo info = new MinMaxInfo();
            SendMessage(hwnd, 0x0024, IntPtr.Zero, ref info);
            return info;
        }
    }
"""

MEASURE_METHOD = r"""
        public string MeasureWindowMinimum()
        {
            IntPtr hwnd = Handle;
            WindowMinimumProbe.Rect outer;
            WindowMinimumProbe.Rect client;
            WindowMinimumProbe.GetWindowRect(hwnd, out outer);
            WindowMinimumProbe.GetClientRect(hwnd, out client);
            WindowMinimumProbe.MinMaxInfo info = WindowMinimumProbe.QueryMinMax(hwnd);
            int dpi = 96;
            try { dpi = (int)WindowMinimumProbe.GetDpiForWindow(hwnd); }
            catch (EntryPointNotFoundException) { }
            if (dpi <= 0) dpi = 96;
            System.Drawing.Size working = Screen.FromHandle(hwnd).WorkingArea.Size;
            System.Reflection.MethodInfo floor = typeof(MainForm).GetMethod("ComputeMinimumWindowSizeAtDpi",
                System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
            System.Drawing.Size scaled144 = (System.Drawing.Size)floor.Invoke(this, new object[] { (object)144, (object)false });
            System.Drawing.Size scaled192 = (System.Drawing.Size)floor.Invoke(this, new object[] { (object)192, (object)false });
            System.Drawing.Size scaled480 = (System.Drawing.Size)floor.Invoke(this, new object[] { (object)480, (object)false });
            return "{\"ok\":true,\"mode\":\"" + (appMode ? "app" : "browse") + "\""
                + ",\"dpi\":" + dpi
                + ",\"outerWidth\":" + (outer.Right - outer.Left)
                + ",\"outerHeight\":" + (outer.Bottom - outer.Top)
                + ",\"clientWidth\":" + (client.Right - client.Left)
                + ",\"clientHeight\":" + (client.Bottom - client.Top)
                + ",\"minTrackWidth\":" + info.MinTrackSize.X
                + ",\"minTrackHeight\":" + info.MinTrackSize.Y
                + ",\"workingWidth\":" + working.Width
                + ",\"workingHeight\":" + working.Height
                + ",\"floor144Width\":" + scaled144.Width
                + ",\"floor144Height\":" + scaled144.Height
                + ",\"floor192Width\":" + scaled192.Width
                + ",\"floor192Height\":" + scaled192.Height
                + ",\"floor480Width\":" + scaled480.Width
                + ",\"floor480Height\":" + scaled480.Height + "}";
        }
"""

PROBE_BRANCH = r"""
            if (args.Length == 3 && args[0] == "--measure-window-minimum")
            {
                try
                {
                    Uri probeUri;
                    if (!MainForm.TryParseInitial(true, "http://127.0.0.1:9/", out probeUri)) return 2;
                    MainForm probeForm = new MainForm(args[2] == "app", probeUri.AbsoluteUri, true);
                    probeForm.StartPosition = FormStartPosition.Manual;
                    probeForm.Location = new System.Drawing.Point(-32000, -32000);
                    probeForm.Opacity = 0;
                    probeForm.ShowInTaskbar = false;
                    string report = probeForm.MeasureWindowMinimum();
                    File.WriteAllText(args[1], report);
                    probeForm.Dispose();
                    return 0;
                }
                catch (Exception ex)
                {
                    File.WriteAllText(args[1], "{\"ok\":false,\"error\":\"" + ex.ToString().Replace("\"", "'") + "\"}");
                    return 1;
                }
            }
"""


def instrumented_source() -> str:
    source = BROWSER_SOURCE.read_text(encoding="utf-8")
    anchor = "        public async Task RunSelfTestAsync(string externalUrl, string nextUrl, string reportPath)"
    if source.count(anchor) != 1:
        raise RuntimeError("Browser.cs measurement anchor changed")
    source = source.replace(anchor, MEASURE_METHOD + "\n" + anchor)
    anchor = "    internal static class Program"
    if source.count(anchor) != 1:
        raise RuntimeError("Browser.cs program anchor changed")
    source = source.replace(anchor, PROBE_TYPE + "\n" + anchor)
    anchor = '            if (args.Length == 5 && args[0] == "--self-test")'
    if source.count(anchor) != 1:
        raise RuntimeError("Browser.cs branch anchor changed")
    return source.replace(anchor, PROBE_BRANCH + anchor)


def build_probe(temp: Path) -> Path:
    compiler = Path(r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe")
    core = BROWSER_BUILD / "Microsoft.Web.WebView2.Core.dll"
    winforms = BROWSER_BUILD / "Microsoft.Web.WebView2.WinForms.dll"
    loader = BROWSER_BUILD / "WebView2Loader.dll"
    missing = [str(p) for p in (compiler, core, winforms, loader, BROWSER_ICON) if not p.is_file()]
    if missing:
        raise RuntimeError("missing native browser build dependency: " + ", ".join(missing))
    source = temp / "Browser.windowminimum.cs"
    source.write_text(instrumented_source(), encoding="utf-8")
    exe = temp / "lile-browser-windowminimum.exe"
    compile_run = subprocess.run(
        [str(compiler), "/nologo", "/target:winexe", "/platform:x64", f"/out:{exe}",
         f"/reference:{core}", f"/reference:{winforms}", f"/resource:{BROWSER_ICON},LileBrowser.lile.ico",
         str(source)],
        capture_output=True, text=True, timeout=120)
    if compile_run.returncode:
        raise RuntimeError("temporary browser compile failed: " + compile_run.stdout + compile_run.stderr)
    for dep in (core, winforms, loader):
        shutil.copy2(dep, temp / dep.name)
    return exe


def measure(exe: Path, mode: str, temp: Path) -> dict:
    report = temp / f"window-minimum-{mode}.json"
    report.unlink(missing_ok=True)
    env = os.environ.copy()
    env["LILE_BROWSER_DATA_DIR"] = str(temp / f"profile-{mode}")
    process = subprocess.run([str(exe), "--measure-window-minimum", str(report), mode], cwd=exe.parent,
                             env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if not report.is_file():
        raise RuntimeError(f"window minimum probe ({mode}) produced no report; exit={process.returncode} "
                           f"stdout={process.stdout!r} stderr={process.stderr!r}")
    details = json.loads(report.read_text(encoding="utf-8"))
    if not details.get("ok"):
        raise RuntimeError(f"window minimum probe ({mode}) failed: {details.get('error')}")
    return details


def expected_floor(details: dict):
    dpi = details["dpi"]
    frame_width = details["outerWidth"] - details["clientWidth"]
    frame_height = details["outerHeight"] - details["clientHeight"]
    width = round(LOGICAL_CLIENT_WIDTH * dpi / BASE_DPI) + frame_width
    height = round(LOGICAL_CLIENT_HEIGHT * dpi / BASE_DPI) + frame_height
    width = min(width, details["workingWidth"])
    height = min(height, details["workingHeight"])
    return width, height


def main() -> int:
    parser = argparse.ArgumentParser(description="Check the native Lite Cowork app window minimum size.")
    parser.add_argument("--browser-dir", type=Path, default=BROWSER_BUILD,
                        help="built browser directory holding the WebView2 assemblies")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "build" / "window-minimum",
                        help="directory for the probe report")
    args = parser.parse_args()
    if os.name != "nt":
        raise SystemExit("the native window minimum check requires Windows")
    globals()["BROWSER_BUILD"] = args.browser_dir.resolve()
    build_dir = globals()["BROWSER_BUILD"]
    if not build_dir.is_dir():
        raise SystemExit(f"built browser directory not found: {build_dir}")
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lile-window-minimum-", ignore_cleanup_errors=True) as temp_dir:
        temp = Path(temp_dir)
        exe = build_probe(temp)
        app = measure(exe, "app", temp)
        browse = measure(exe, "browse", temp)

    app_width, app_height = expected_floor(app)
    if app["minTrackWidth"] != app_width or app["minTrackHeight"] != app_height:
        raise RuntimeError(f"app window track minimum {app['minTrackWidth']}x{app['minTrackHeight']} "
                           f"does not match the expected floor {app_width}x{app_height}: {app}")
    if app["minTrackWidth"] > app["workingWidth"] or app["minTrackHeight"] > app["workingHeight"]:
        raise RuntimeError(f"app window minimum does not fit the working area: {app}")
    frame_width = app["outerWidth"] - app["clientWidth"]
    frame_height = app["outerHeight"] - app["clientHeight"]
    if app["minTrackWidth"] < app["workingWidth"]:
        if app["minTrackWidth"] - frame_width < round(LOGICAL_CLIENT_WIDTH * app["dpi"] / BASE_DPI):
            raise RuntimeError(f"app window client width floor is not met: {app}")
    if app["minTrackHeight"] < app["workingHeight"]:
        if app["minTrackHeight"] - frame_height < round(LOGICAL_CLIENT_HEIGHT * app["dpi"] / BASE_DPI):
            raise RuntimeError(f"app window client height floor is not met: {app}")
    if browse["minTrackWidth"] >= app_width and browse["minTrackHeight"] >= app_height:
        raise RuntimeError(f"the app floor leaked into the normal browse window: {browse}")

    for dpi in (144, 192, 480):
        want_width = min(round(LOGICAL_CLIENT_WIDTH * dpi / BASE_DPI) + frame_width, app["workingWidth"])
        want_height = min(round(LOGICAL_CLIENT_HEIGHT * dpi / BASE_DPI) + frame_height, app["workingHeight"])
        got_width = app[f"floor{dpi}Width"]
        got_height = app[f"floor{dpi}Height"]
        if got_width != want_width or got_height != want_height:
            raise RuntimeError(f"app window floor at {dpi}dpi is {got_width}x{got_height}, expected {want_width}x{want_height}: {app}")
        if got_width > app["workingWidth"] or got_height > app["workingHeight"]:
            raise RuntimeError(f"app window floor at {dpi}dpi does not fit the working area: {app}")

    summary = {"ok": True, "app": app, "browse": browse,
               "expectedFloor": {"width": app_width, "height": app_height}}
    report_file = output / "window-minimum.json"
    report_file.write_text(json.dumps(summary, indent=2, sort_keys=True), encoding="utf-8")
    print(f"PASS: app window minimum {app['minTrackWidth']}x{app['minTrackHeight']} at {app['dpi']}dpi "
          f"(client floor {LOGICAL_CLIENT_WIDTH}x{LOGICAL_CLIENT_HEIGHT}); browse window unchanged at "
          f"{browse['minTrackWidth']}x{browse['minTrackHeight']}; report {report_file}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
