"""Native regression check for the Lite Cowork Windows caption.

The workspace window must keep the standard nonclient frame: caption buttons,
snapping, the system menu and the app icon. Only the caption itself is
restrained: the title is the short product name and the caption colors are the
neutral DWM colors that follow the Windows app theme. Windows high contrast
keeps full control, so the color check is skipped while it is on.

The probe builds a source-instrumented copy of the host, opens a real window
handle offscreen and reads the frame, the icon and the caption back from
Windows.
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

WS_CAPTION = 0x00C00000
WS_THICKFRAME = 0x00040000
WS_SYSMENU = 0x00080000
WS_MINIMIZEBOX = 0x00020000
WS_MAXIMIZEBOX = 0x00010000

LIGHT_CAPTION_COLOR = 0xF4F4F4
DARK_CAPTION_COLOR = 0x1F1F1F
LIGHT_TEXT_COLOR = 0x1B1B1B
DARK_TEXT_COLOR = 0xF2F2F2

PROBE_TYPE = r"""
    internal static class CaptionProbe
    {
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct HighContrastData
        {
            public uint Size;
            public uint Flags;
            public uint DefaultScheme;
        }

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        public static extern bool SystemParametersInfo(uint action, uint param, ref HighContrastData data, uint winIni);

        [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
        public static extern int GetWindowLong(IntPtr hwnd, int index);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int max);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hwnd, int message, IntPtr wparam, IntPtr lparam);

        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
    }
"""

PROBE_BRANCH = r"""
            if (args.Length == 2 && args[0] == "--measure-caption")
            {
                try
                {
                    Uri probeUri;
                    if (!MainForm.TryParseInitial(true, "http://127.0.0.1:9/", out probeUri)) return 2;
                    MainForm probeForm = new MainForm(true, probeUri.AbsoluteUri, true);
                    probeForm.StartPosition = FormStartPosition.Manual;
                    probeForm.Location = new System.Drawing.Point(40, 40);
                    IntPtr hwnd = probeForm.Handle;
                    probeForm.Show();
                    System.Threading.Thread.Sleep(400);
                    int style = CaptionProbe.GetWindowLong(hwnd, -16);
                    System.Text.StringBuilder caption = new System.Text.StringBuilder(256);
                    CaptionProbe.GetWindowText(hwnd, caption, 256);
                    long smallIcon = CaptionProbe.SendMessage(hwnd, 0x007F, new IntPtr(1), IntPtr.Zero).ToInt64();
                    long bigIcon = CaptionProbe.SendMessage(hwnd, 0x007F, IntPtr.Zero, IntPtr.Zero).ToInt64();
                    int captionColor = 0, textColor = 0, borderColor = 0, darkMode = 0;
                    int captionResult = CaptionProbe.DwmGetWindowAttribute(hwnd, 35, out captionColor, 4);
                    int textResult = CaptionProbe.DwmGetWindowAttribute(hwnd, 36, out textColor, 4);
                    int borderResult = CaptionProbe.DwmGetWindowAttribute(hwnd, 34, out borderColor, 4);
                    int darkResult = CaptionProbe.DwmGetWindowAttribute(hwnd, 20, out darkMode, 4);
                    CaptionProbe.HighContrastData contrast = new CaptionProbe.HighContrastData();
                    contrast.Size = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(CaptionProbe.HighContrastData));
                    bool highContrast = CaptionProbe.SystemParametersInfo(0x0042, contrast.Size, ref contrast, 0) && (contrast.Flags & 1) != 0;
                    string title = caption.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"");
                    string hostReport = probeForm.CaptionThemeReport().Replace("\\", "\\\\").Replace("\"", "\\\"");
                    string json = "{\"ok\":true"
                        + ",\"title\":\"" + title + "\""
                        + ",\"style\":" + style
                        + ",\"smallIcon\":" + smallIcon
                        + ",\"bigIcon\":" + bigIcon
                        + ",\"captionColor\":" + captionColor
                        + ",\"captionResult\":" + captionResult
                        + ",\"textColor\":" + textColor
                        + ",\"textResult\":" + textResult
                        + ",\"borderColor\":" + borderColor
                        + ",\"borderResult\":" + borderResult
                        + ",\"darkMode\":" + darkMode
                        + ",\"darkResult\":" + darkResult
                        + ",\"highContrast\":" + (highContrast ? "true" : "false")
                        + ",\"hostReport\":\"" + hostReport + "\""
                        + "}";
                    File.WriteAllText(args[1], json);
                    probeForm.Hide();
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
        raise RuntimeError("missing cached native browser build dependency: " + ", ".join(missing))
    source = temp / "Browser.caption.cs"
    source.write_text(instrumented_source(), encoding="utf-8")
    exe = temp / "lile-browser-caption.exe"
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


def measure(exe: Path, temp: Path) -> dict:
    report = temp / "caption.json"
    report.unlink(missing_ok=True)
    env = os.environ.copy()
    env["LILE_BROWSER_DATA_DIR"] = str(temp / "profile")
    process = subprocess.run([str(exe), "--measure-caption", str(report)], cwd=exe.parent,
                             env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if not report.is_file():
        raise RuntimeError(f"caption probe produced no report; exit={process.returncode} "
                           f"stdout={process.stdout!r} stderr={process.stderr!r}")
    details = json.loads(report.read_text(encoding="utf-8"))
    if not details.get("ok"):
        raise RuntimeError(details.get("error"))
    return details


def check(details: dict) -> None:
    title = details["title"]
    if title != "Lite Cowork":
        raise RuntimeError(f"the workspace caption must be exactly 'Lite Cowork', got {title!r}")
    style = details["style"]
    missing = [name for name, flag in (("caption", WS_CAPTION), ("thickframe", WS_THICKFRAME),
                                        ("sysmenu", WS_SYSMENU), ("minimizebox", WS_MINIMIZEBOX),
                                        ("maximizebox", WS_MAXIMIZEBOX)) if not style & flag]
    if missing:
        raise RuntimeError(f"the standard nonclient frame is incomplete, missing {missing} (style=0x{style:08X})")
    if not details["smallIcon"] or not details["bigIcon"]:
        raise RuntimeError("the app icon is missing from the window")
    if details["highContrast"]:
        print("PASS: caption title, standard frame and app icon verified; high contrast is on, so the "
              "caption colors were left to Windows.")
        return
    host = json.loads(details["hostReport"])
    if not host["applied"] or not host["captionColorApplied"]:
        raise RuntimeError(f"the host did not apply a caption color: {host}")
    caption = host["captionColor"]
    if caption == LIGHT_CAPTION_COLOR:
        expected_text = LIGHT_TEXT_COLOR
    elif caption == DARK_CAPTION_COLOR:
        expected_text = DARK_TEXT_COLOR
    else:
        raise RuntimeError(f"the caption color is not one of the neutral colors: 0x{caption:08X}")
    if host["textColor"] != expected_text:
        raise RuntimeError(f"the caption text color 0x{host['textColor']:08X} does not match the caption color")
    if (caption == DARK_CAPTION_COLOR) != host["dark"]:
        raise RuntimeError("the immersive dark mode flag does not match the caption color")
    if details["darkResult"] != 0:
        raise RuntimeError(f"the immersive dark mode attribute is not readable: {details['darkResult']}")
    if bool(details["darkMode"]) != host["dark"]:
        raise RuntimeError("Windows does not report the immersive dark mode flag the host set")
    print(f"PASS: caption 'Lite Cowork', standard frame (caption, thickframe, sysmenu, min/max buttons), "
          f"app icon, neutral caption 0x{caption:08X} with matching text color.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Check the native Lite Cowork workspace caption.")
    parser.add_argument("--report", type=Path, default=ROOT / "build" / "browser-caption" / "caption.json")
    args = parser.parse_args()
    if os.name != "nt":
        raise SystemExit("the native caption check requires Windows")
    source = BROWSER_SOURCE.read_text(encoding="utf-8")
    if "FormBorderStyle = FormBorderStyle.None" in source:
        raise RuntimeError("the host replaces the standard nonclient frame")
    if 'Text = isApp ? "Lite Cowork" : "Lite Cowork · Browser";' not in source:
        raise RuntimeError("the workspace caption text is not the short product name")
    with tempfile.TemporaryDirectory(prefix="lile-caption-", ignore_cleanup_errors=True) as temp_dir:
        temp = Path(temp_dir)
        exe = build_probe(temp)
        details = measure(exe, temp)
    report = args.report.resolve()
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(json.dumps(details, indent=2), encoding="utf-8")
    check(details)
    print(f"report: {report}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
