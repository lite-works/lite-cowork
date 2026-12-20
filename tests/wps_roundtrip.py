#!/usr/bin/env python3
"""Open synthetic Lile Office outputs in private, hidden WPS COM instances.

The runner refuses to start if a Writer, Spreadsheets, or Presentation process
is already running, uses DispatchEx (never GetActiveObject), opens only private
scratch copies, disables UI alerts/macros/link updates, and quits only instances
it created. It never terminates a process.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile
import time
import traceback

try:
    import pythoncom
    import win32com.client
    import win32process
except ImportError:  # Make the local prerequisite explicit in the JSON result.
    pythoncom = None  # type: ignore[assignment]
    win32com = None  # type: ignore[assignment]
    win32process = None  # type: ignore[assignment]


FILES = {
    "docx": ("sample-edited.docx", "QA-DOCX-EDIT-7F2A"),
    "pptx": ("sample-edited.pptx", "QA-PPTX-EDIT-8B3C"),
    "xlsx": ("sample-edited.xlsx", None),
}
APP_CONFIG = {
    "docx": {"progid": "KWPS.Application", "process_names": {"wps.exe"}},
    "pptx": {"progid": "KWPP.Application", "process_names": {"wpp.exe", "wps.exe"}},
    "xlsx": {"progid": "KET.Application", "process_names": {"et.exe"}},
}
WPS_PROCESS_NAMES = {"wps.exe", "et.exe", "wpp.exe"}
WPS_BACKGROUND_NAMES = {"wpscloudsvr.exe"}
RENDERER_SIGNATURES = ("-entry=cefrenderentrypoint", "--type=renderer", "jsapibrowser.dll",
                       "promecefpluginhost.exe")
XL_CALC_AUTOMATIC = -4105
XL_OPEN_XML_WORKBOOK = 51
WD_FORMAT_DOCUMENT_DEFAULT = 16
PP_SAVE_AS_OPEN_XML_PRESENTATION = 24
MSO_AUTOMATION_SECURITY_FORCE_DISABLE = 3


def result(status: str, **fields: object) -> dict[str, object]:
    return {"status": status, **fields}


def process_snapshot() -> dict[int, dict[str, object]]:
    """Return WPS processes, allowing only exact helper signatures with no windows."""
    import psutil

    visible_pids: set[int] | None = None
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            visible_pids = set()
            callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

            def visit(hwnd: int, _lparam: int) -> bool:
                if ctypes.windll.user32.IsWindowVisible(hwnd):
                    owner = wintypes.DWORD()
                    ctypes.windll.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
                    visible_pids.add(int(owner.value))
                return True

            ctypes.windll.user32.EnumWindows(callback_type(visit), 0)
        except Exception:
            visible_pids = None

    selected: dict[int, dict[str, object]] = {}
    for process in psutil.process_iter(["pid", "name", "exe", "cmdline"]):
        try:
            name = (process.info.get("name") or "").casefold()
            if name in WPS_PROCESS_NAMES or name in WPS_BACKGROUND_NAMES:
                command_line = process.info.get("cmdline") or []
                combined = " ".join(str(item) for item in command_line).casefold()
                renderer_signature = next((signature for signature in RENDERER_SIGNATURES if signature in combined), None)
                visible = None if visible_pids is None else int(process.info["pid"]) in visible_pids
                helper_kind = None
                basis = "not a known helper signature"
                if name == "wps.exe" and renderer_signature is not None:
                    helper_kind, basis = "renderer_helper", renderer_signature
                elif name == "wps.exe" and "aspcenter.dll" in combined and "--host" in combined:
                    helper_kind, basis = "plugin_helper", "aspcenter+host"
                elif name == "wpscloudsvr.exe" and "/wpscloudlaunch" in combined and "/run_plugin" in combined:
                    helper_kind, basis = "cloud_helper", "wpscloudlaunch+run_plugin"
                if helper_kind and visible is not False:
                    helper_kind, basis = None, basis + "; visible-window query did not prove hidden"
                selected[int(process.info["pid"])] = {
                    "name": process.info.get("name"),
                    "kind": helper_kind or "app_or_unclassified",
                    "classification_basis": basis,
                    "visible_window": visible,
                }
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue
    return selected


def foreground_window() -> tuple[int, int] | None:
    if os.name != "nt":
        return None
    try:
        import ctypes

        hwnd = int(ctypes.windll.user32.GetForegroundWindow())
        if not hwnd:
            return (0, 0)
        pid = ctypes.c_ulong()
        ctypes.windll.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return hwnd, int(pid.value)
    except Exception:
        return None


def owner_pid(app: object) -> int | None:
    """Resolve the application window owner so an active-session attach is caught."""
    hwnd = None
    for attr in ("Hwnd", "HWND", "hWnd"):
        try:
            hwnd = int(getattr(app, attr))
            if hwnd:
                break
        except Exception:
            pass
    if hwnd and win32process is not None:
        try:
            return int(win32process.GetWindowThreadProcessId(hwnd)[1])
        except Exception:
            pass
    return None


def launched_pids(kind: str, before: dict[int, dict[str, object]]) -> list[int]:
    """List matching primary-app PIDs created since DispatchEx began."""
    names = APP_CONFIG[kind]["process_names"]
    return sorted(pid for pid, info in process_snapshot().items()
                  if pid not in before and str(info.get("name", "")).casefold() in names
                  and info.get("kind") == "app_or_unclassified")


def prove_new_instance(app: object, kind: str, before: dict[int, dict[str, object]]) -> tuple[int | None, list[int]]:
    """Prove DispatchEx yielded a new app process before issuing any COM methods."""
    pid = owner_pid(app)
    new_pids = launched_pids(kind, before)
    if pid is not None:
        if pid in before:
            raise RuntimeError(f"DispatchEx resolved to pre-existing WPS process {pid}; refusing to use or quit it")
        return pid, new_pids
    if not new_pids:
        raise RuntimeError(f"could not prove DispatchEx started a new WPS {kind} process; refusing to use or quit it")
    return None, new_pids


def configure_hidden(app: object, kind: str) -> None:
    """Set only per-instance automation settings; do not modify global options."""
    # WPS Presentation exposes no writable Application.Visible property;
    # Presentations.Open(..., WithWindow=False) is its hidden-window control.
    settings = [("DisplayAlerts", 0), ("ScreenUpdating", False),
                ("EnableEvents", False),
                ("AutomationSecurity", MSO_AUTOMATION_SECURITY_FORCE_DISABLE)]
    if kind != "pptx":
        settings.insert(0, ("Visible", False))
    for name, value in settings:
        try:
            setattr(app, name, value)
        except Exception:
            if name in ("Visible", "DisplayAlerts"):
                raise RuntimeError(f"{kind} COM server rejected required {name}=False/0")
    if kind == "xlsx":
        try:
            app.AskToUpdateLinks = False
            app.Calculation = XL_CALC_AUTOMATIC
        except Exception as exc:
            raise RuntimeError(f"Spreadsheet COM server rejected safe calculation/link settings: {exc}") from exc


def run_xlsx(path: Path, output: Path, report: dict[str, object]) -> dict[str, object]:
    app = None
    book = None
    pid = None
    owns_instance = False
    before = process_snapshot()
    initial_focus = foreground_window()
    try:
        app = win32com.client.DispatchEx(APP_CONFIG["xlsx"]["progid"])
        pid, new_pids = prove_new_instance(app, "xlsx", before)
        owns_instance = True
        configure_hidden(app, "xlsx")
        # Open only a disposable copy and suppress external updates and MRU writes.
        book = app.Workbooks.Open(str(path), UpdateLinks=0, ReadOnly=False,
                                  AddToMru=False, IgnoreReadOnlyRecommended=True)
        data = book.Worksheets("Data")
        reopened = data.Range("B3").Value2
        app.CalculateFullRebuild()
        other = book.Worksheets("Other")
        formula = str(data.Range("B3").Formula)
        computed = data.Range("B3").Value2
        details = {
            "Data!B1": data.Range("B1").Value2,
            "Data!B2": data.Range("B2").Value2,
            "Data!B3_formula": formula,
            "Data!B3_recalculated": computed,
            "Data!B3_reopened": reopened,
            "Other!AA101": other.Range("AA101").Value2,
        }
        if details["Data!B1"] != 10 or details["Data!B2"] != 25:
            raise AssertionError(f"expected numeric Data!B1=10 and B2=25, got {details}")
        if formula.strip().upper() != "=SUM(B1:B2)":
            raise AssertionError(f"formula changed or missing: {formula!r}")
        if reopened != 35:
            raise AssertionError(f"WPS expected 35 on ordinary open: {details}")
        if float(computed) != 35:
            raise AssertionError(f"WPS did not recalculate Data!B3 to 35: {computed!r}")
        if details["Other!AA101"] != "sentinel":
            raise AssertionError(f"Other!AA101 sentinel changed: {details['Other!AA101']!r}")
        book.SaveAs(str(output), FileFormat=XL_OPEN_XML_WORKBOOK, AddToMru=False)
        book.Close(SaveChanges=False)
        book = None
        return result("pass", **details, process_id=pid, process_ids=new_pids, saved_private_copy=True,
                      com_progid=APP_CONFIG["xlsx"]["progid"], dispatch="DispatchEx")
    finally:
        if book is not None:
            try:
                book.Close(SaveChanges=False)
            except Exception:
                pass
        if app is not None and owns_instance:
            try:
                app.Quit()
            except Exception:
                pass
            app = None
        if initial_focus is not None and foreground_window() != initial_focus:
            report["focus_check"] = result("fail", reason="foreground window changed during hidden WPS automation",
                                            before=initial_focus, after=foreground_window())


def run_docx(path: Path, output: Path, report: dict[str, object]) -> dict[str, object]:
    app = None
    doc = None
    before = process_snapshot()
    initial_focus = foreground_window()
    pid = None
    owns_instance = False
    try:
        app = win32com.client.DispatchEx(APP_CONFIG["docx"]["progid"])
        pid, new_pids = prove_new_instance(app, "docx", before)
        owns_instance = True
        configure_hidden(app, "docx")
        doc = app.Documents.Open(FileName=str(path), ConfirmConversions=False, ReadOnly=False,
                                 AddToRecentFiles=False, Revert=False, OpenAndRepair=False,
                                 NoEncodingDialog=True, Visible=False)
        text = str(doc.Content.Text)
        marker = FILES["docx"][1]
        if marker not in text:
            raise AssertionError(f"DOCX edit marker missing: {marker}")
        doc.SaveAs2(FileName=str(output), FileFormat=WD_FORMAT_DOCUMENT_DEFAULT,
                    AddToRecentFiles=False)
        doc.Close(SaveChanges=False)
        doc = None
        return result("pass", marker=marker, content_characters=len(text), process_id=pid,
                      process_ids=new_pids, saved_private_copy=True,
                      com_progid=APP_CONFIG["docx"]["progid"], dispatch="DispatchEx")
    finally:
        if doc is not None:
            try:
                doc.Close(SaveChanges=False)
            except Exception:
                pass
        if app is not None and owns_instance:
            try:
                app.Quit()
            except Exception:
                pass
        if initial_focus is not None and foreground_window() != initial_focus:
            report["focus_check"] = result("fail", reason="foreground window changed during hidden WPS automation",
                                            before=initial_focus, after=foreground_window())


def run_pptx(path: Path, output: Path, report: dict[str, object]) -> dict[str, object]:
    app = None
    deck = None
    before = process_snapshot()
    initial_focus = foreground_window()
    pid = None
    owns_instance = False
    try:
        app = win32com.client.DispatchEx(APP_CONFIG["pptx"]["progid"])
        pid, new_pids = prove_new_instance(app, "pptx", before)
        owns_instance = True
        configure_hidden(app, "pptx")
        deck = app.Presentations.Open(FileName=str(path), ReadOnly=False,
                                      Untitled=False, WithWindow=False)
        marker = FILES["pptx"][1]
        texts = []
        for slide_index in range(1, int(deck.Slides.Count) + 1):
            slide = deck.Slides(slide_index)
            for shape_index in range(1, int(slide.Shapes.Count) + 1):
                shape = slide.Shapes(shape_index)
                try:
                    if shape.HasTextFrame and shape.TextFrame.HasText:
                        texts.append(str(shape.TextFrame.TextRange.Text))
                except Exception:
                    continue
        combined = "\n".join(texts)
        if marker not in combined:
            raise AssertionError(f"PPTX edit marker missing: {marker}")
        slide_count = int(deck.Slides.Count)
        deck.SaveAs(str(output), PP_SAVE_AS_OPEN_XML_PRESENTATION)
        deck.Close()
        deck = None
        return result("pass", marker=marker, slides=slide_count, text_shapes=len(texts),
                      process_id=pid, process_ids=new_pids, saved_private_copy=True,
                      com_progid=APP_CONFIG["pptx"]["progid"], dispatch="DispatchEx")
    finally:
        if deck is not None:
            try:
                deck.Close()
            except Exception:
                pass
        if app is not None and owns_instance:
            try:
                app.Quit()
            except Exception:
                pass
        if initial_focus is not None and foreground_window() != initial_focus:
            report["focus_check"] = result("fail", reason="foreground window changed during hidden WPS automation",
                                            before=initial_focus, after=foreground_window())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-dir", required=True, type=Path,
                        help="directory containing synthetic sample-edited Office files")
    parser.add_argument("--output", required=True, type=Path, help="JSON evidence report path")
    args = parser.parse_args()
    report: dict[str, object] = {
        "schema": "lite-cowork.wps-roundtrip.v1",
        "started_at_epoch": time.time(),
        "input_dir": str(args.input_dir.resolve()),
        "scope": "synthetic local files only; isolated DispatchEx instances; private scratch copies; no credentials",
        "isolation": {"dispatch": "DispatchEx",
                      "visibility_controls": {"writer_spreadsheets": "Application.Visible=False",
                                              "presentation": "Presentations.Open(WithWindow=False)"}, "alerts": 0,
                      "macros": "force disabled where supported", "external_links": "not updated",
                      "existing_wps_processes": [], "known_renderer_helpers": [],
                      "process_termination": "never"},
        "files": {},
    }
    failures = False
    try:
        if os.name != "nt":
            raise RuntimeError("WPS COM automation requires Windows")
        if pythoncom is None or win32com is None or win32process is None:
            raise RuntimeError("pywin32 is required (pythoncom, win32com, win32process)")
        preexisting = process_snapshot()
        safe_helpers = {"renderer_helper", "plugin_helper", "cloud_helper"}
        active = {pid: info for pid, info in preexisting.items() if info["kind"] not in safe_helpers}
        helpers = {pid: info for pid, info in preexisting.items() if info["kind"] == "renderer_helper"}
        plugin_helpers = {pid: info for pid, info in preexisting.items() if info["kind"] == "plugin_helper"}
        cloud_helpers = {pid: info for pid, info in preexisting.items() if info["kind"] == "cloud_helper"}
        report["isolation"]["existing_wps_processes"] = active  # type: ignore[index]
        report["isolation"]["known_renderer_helpers"] = helpers  # type: ignore[index]
        report["isolation"]["known_plugin_helpers"] = plugin_helpers  # type: ignore[index]
        report["isolation"]["known_wps_cloud_helpers"] = cloud_helpers  # type: ignore[index]
        if active:
            raise RuntimeError("refusing to run because an existing WPS app, plugin, or cloud-host process is present; no existing process was contacted")
        if foreground_window() is None:
            report["focus_check"] = result("skipped", reason="could not query foreground window")
        missing = [name for name, _marker in FILES.values() if not (args.input_dir / name).is_file()]
        if missing:
            raise FileNotFoundError("missing inputs: " + ", ".join(missing))
        # No source document is opened by WPS: each input is staged under an
        # unshared temporary directory and its save goes to a different file.
        with tempfile.TemporaryDirectory(prefix="lile-wps-proof-") as scratch_name:
            scratch = Path(scratch_name)
            staged: dict[str, Path] = {}
            outputs: dict[str, Path] = {}
            for kind, (filename, _marker) in FILES.items():
                source_copy = scratch / ("input-" + filename)
                shutil.copyfile(args.input_dir / filename, source_copy)
                staged[kind] = source_copy
                outputs[kind] = scratch / ("wps-" + filename)
            # COM is initialized on this thread. One application at a time
            # limits interference and makes each owner PID independently auditable.
            pythoncom.CoInitializeEx(pythoncom.COINIT_APARTMENTTHREADED)
            try:
                report["files"]["xlsx"] = run_xlsx(staged["xlsx"], outputs["xlsx"], report)  # type: ignore[index]
                report["files"]["docx"] = run_docx(staged["docx"], outputs["docx"], report)  # type: ignore[index]
                report["files"]["pptx"] = run_pptx(staged["pptx"], outputs["pptx"], report)  # type: ignore[index]
            finally:
                pythoncom.CoUninitialize()
            for kind, path in outputs.items():
                info = report["files"][kind]  # type: ignore[index]
                if not path.is_file() or path.stat().st_size == 0:
                    info.update(status="fail", error="WPS did not produce the expected private saved copy")
            if report.get("focus_check", {}).get("status") == "fail":  # type: ignore[union-attr]
                failures = True
            failures = failures or any(item.get("status") != "pass" for item in report["files"].values())  # type: ignore[union-attr]
    except Exception as exc:
        failures = True
        report["error"] = f"{type(exc).__name__}: {exc}"
        report["traceback"] = traceback.format_exc(limit=4)
        report.setdefault("files", {})
        for kind in FILES:
            report["files"].setdefault(kind, result("blocked", reason=str(exc)))  # type: ignore[union-attr]
    report["finished_at_epoch"] = time.time()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
