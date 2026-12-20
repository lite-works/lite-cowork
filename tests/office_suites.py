#!/usr/bin/env python3
"""Validate synthetic saved office copies with independent local office suites.

This runner never attaches to an existing desktop session. LibreOffice runs with
its own temporary profile; WPS and Microsoft Office COM are reported as skipped
because COM applications share the interactive Windows profile. Open XML SDK
validation runs in a temporary .NET project and is removed with the temp folder.

Expected inputs are sample-edited.docx, sample-edited.pptx, and
sample-edited.xlsx under --input-dir. The script writes a JSON report to --output.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import zipfile

from docx import Document
from openpyxl import load_workbook
from pypdf import PdfReader
from pptx import Presentation


INPUTS = {
    "docx": ("sample-edited.docx", "QA-DOCX-EDIT-7F2A"),
    "pptx": ("sample-edited.pptx", "QA-PPTX-EDIT-8B3C"),
    "xlsx": ("sample-edited.xlsx", None),
}


def result(status: str, **fields: object) -> dict[str, object]:
    return {"status": status, **fields}


def find_executable(name: str, candidates: list[str]) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    for candidate in candidates:
        if Path(candidate).is_file():
            return candidate
    return None


def check_input(path: Path, kind: str, marker: str | None) -> dict[str, object]:
    if not path.is_file():
        return result("fail", error=f"missing input: {path.name}")
    try:
        with zipfile.ZipFile(path) as package:
            bad_member = package.testzip()
            if bad_member:
                raise ValueError(f"corrupt ZIP member {bad_member}")
        if kind == "docx":
            doc = Document(path)
            text = "\n".join(p.text for p in doc.paragraphs)
            text += "\n" + "\n".join(c.text for t in doc.tables for row in t.rows for c in row.cells)
            if marker not in text:
                raise AssertionError(f"missing edit marker {marker}")
        elif kind == "pptx":
            presentation = Presentation(path)
            text = "\n".join(shape.text for slide in presentation.slides for shape in slide.shapes if shape.has_text_frame)
            if marker not in text:
                raise AssertionError(f"missing edit marker {marker}")
        else:
            workbook = load_workbook(path, data_only=False, read_only=True)
            try:
                if workbook["Data"]["B1"].value != 10 or workbook["Data"]["B2"].value != 25:
                    raise AssertionError("Data!B1:B2 values differ from 10 and 25")
                if workbook["Data"]["B3"].value not in ("=SUM(B1:B2)", "=SUM(B1:B2) "):
                    raise AssertionError(f"unexpected Data!B3 formula: {workbook['Data']['B3'].value!r}")
                if workbook["Other"]["AA101"].value != "sentinel":
                    raise AssertionError("Other!AA101 sentinel did not persist")
            finally:
                workbook.close()
        return result("pass", bytes=path.stat().st_size)
    except Exception as exc:  # report parser details per-file, continue other suites
        return result("fail", error=f"{type(exc).__name__}: {exc}")


def lo_check(soffice: str | None, files: dict[str, Path], temp_root: Path, out_dir: Path) -> dict[str, object]:
    if not soffice:
        return result("skipped", reason="LibreOffice soffice executable not found")
    profile = temp_root / "lo-profile"
    out_dir.mkdir(parents=True, exist_ok=True)
    scratch = temp_root / "render"
    converted: dict[str, str] = {}
    errors: list[str] = []
    for kind, source in files.items():
        kind_dir = scratch / kind
        kind_dir.mkdir(parents=True)
        command = [
            soffice,
            "--headless",
            "--nologo",
            "--nodefault",
            "--nofirststartwizard",
            f"-env:UserInstallation={profile.as_uri()}",
            "--convert-to",
            "pdf",
            "--outdir",
            str(kind_dir),
            str(source),
        ]
        try:
            run = subprocess.run(command, capture_output=True, text=True, timeout=90, check=False)
            pdf = kind_dir / f"{source.stem}.pdf"
            if run.returncode != 0 or not pdf.is_file() or pdf.stat().st_size == 0:
                errors.append(f"{source.name}: exit {run.returncode}; {run.stderr[-1000:] or run.stdout[-1000:]}")
            else:
                rendered = "\n".join(page.extract_text() or "" for page in PdfReader(str(pdf)).pages)
                if kind in ("docx", "pptx"):
                    expected = INPUTS[kind][1]
                    if expected not in rendered:
                        errors.append(f"{source.name}: PDF rendered successfully but marker {expected!r} was absent from extracted text")
                        continue
                else:
                    missing = [value for value in ("10", "25", "35", "sentinel") if value not in rendered]
                    if missing:
                        errors.append(f"{source.name}: PDF rendered successfully but expected cell text was absent: {missing}")
                        continue
                destination = out_dir / f"{source.stem}-{kind}.pdf"
                shutil.copyfile(pdf, destination)
                converted[kind] = str(destination)
        except Exception as exc:
            errors.append(f"{source.name}: {type(exc).__name__}: {exc}")
    if errors:
        return result("fail", errors=errors, converted=converted)
    return result("pass", converted=converted, content_checks={"docx": INPUTS["docx"][1], "pptx": INPUTS["pptx"][1], "xlsx": ["10", "25", "35", "sentinel"]}, isolation="temporary LibreOffice user profile")


def openxml_check(dotnet: str | None, files: dict[str, Path], temp_root: Path) -> dict[str, object]:
    if not dotnet:
        return result("skipped", reason="dotnet executable not found")
    try:
        sdks = subprocess.run([dotnet, "--list-sdks"], capture_output=True, text=True, timeout=10, check=False)
    except Exception as exc:
        return result("skipped", reason=f"could not query .NET SDK availability: {exc}")
    if sdks.returncode != 0 or not sdks.stdout.strip():
        return result("skipped", reason=".NET SDK not installed; only runtime/host is available")
    project = temp_root / "openxml-validator"
    project.mkdir()
    (project / "OpenXmlValidator.csproj").write_text(
        """<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net8.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup><ItemGroup><PackageReference Include=\"DocumentFormat.OpenXml\" Version=\"3.3.0\" /></ItemGroup></Project>\n""",
        encoding="utf-8",
    )
    (project / "Program.cs").write_text(
        """using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Validation;
using System.Text.Json;
var output = new Dictionary<string, object>();
foreach (var path in args) {
  try {
    using var package = path.EndsWith(".docx", StringComparison.OrdinalIgnoreCase)
      ? (OpenXmlPackage)WordprocessingDocument.Open(path, false)
      : path.EndsWith(".pptx", StringComparison.OrdinalIgnoreCase)
        ? PresentationDocument.Open(path, false)
        : SpreadsheetDocument.Open(path, false);
    var issues = new OpenXmlValidator(DocumentFormat.OpenXml.FileFormatVersions.Office2019).Validate(package).Take(20)
      .Select(e => new { id = e.Id, description = e.Description, part = e.Part?.Uri.ToString(), path = e.Path?.XPath }).ToArray();
    output[Path.GetFileName(path)] = new { status = issues.Length == 0 ? "pass" : "fail", issues };
  } catch (Exception ex) { output[Path.GetFileName(path)] = new { status = "fail", error = ex.Message }; }
}
Console.WriteLine(JsonSerializer.Serialize(output));
""",
        encoding="utf-8",
    )
    try:
        run = subprocess.run(
            [dotnet, "run", "--project", str(project / "OpenXmlValidator.csproj"), "--configuration", "Release", "--", *map(str, files.values())],
            cwd=project,
            capture_output=True,
            text=True,
            timeout=240,
            check=False,
        )
        if run.returncode != 0:
            return result("fail", error="Open XML SDK project failed", exit_code=run.returncode, stderr=run.stderr[-3000:], stdout=run.stdout[-1000:])
        lines = [line for line in run.stdout.splitlines() if line.lstrip().startswith("{")]
        parsed = json.loads(lines[-1]) if lines else {}
        if set(parsed) != {file.name for file in files.values()}:
            return result("fail", error="Open XML SDK did not report every document")
        failed = {name: info for name, info in parsed.items() if info.get("status") != "pass"}
        return result("fail" if failed else "pass", target="Office2019", files=parsed, errors=failed)
    except subprocess.TimeoutExpired:
        return result("fail", error="Open XML SDK restore/validation timed out after 240 seconds")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-dir", required=True, type=Path, help="directory containing synthetic saved DOCX/PPTX/XLSX copies")
    parser.add_argument("--output", required=True, type=Path, help="JSON report path")
    parser.add_argument("--soffice", type=Path, help="optional path to soffice.exe (also accepts LILE_SOFFICE)")
    args = parser.parse_args()
    # The .NET validator runs in its own temporary project directory.
    args.input_dir = args.input_dir.resolve()
    args.output = args.output.resolve()
    inputs = {kind: args.input_dir / filename for kind, (filename, _marker) in INPUTS.items()}
    report: dict[str, object] = {
        "schema": "lite-cowork.office-validation.v1",
        "input_dir": str(args.input_dir.resolve()),
        "started_at_epoch": time.time(),
        "inputs": {kind: check_input(path, kind, marker) for kind, (filename, marker) in INPUTS.items() for path in [args.input_dir / filename]},
        "suites": {},
    }
    files = {kind: path for kind, path in inputs.items() if report["inputs"][kind]["status"] == "pass"}  # type: ignore[index]
    with tempfile.TemporaryDirectory(prefix="lile-office-qa-") as temp:
        temp_root = Path(temp)
        soffice = str(args.soffice) if args.soffice else os.environ.get("LILE_SOFFICE") or find_executable("soffice", [r"C:\Program Files\LibreOffice\program\soffice.exe", r"C:\Program Files (x86)\LibreOffice\program\soffice.exe"])
        dotnet = find_executable("dotnet", [r"C:\Program Files\dotnet\dotnet.exe"])
        try:
            import winreg

            def registered(progid: str) -> bool:
                try:
                    winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, progid)
                    return True
                except OSError:
                    return False

            wps_present = any(registered(progid) for progid in ("KWPS.Application", "KET.Application", "KWPP.Application"))
            office_present = any(registered(progid) for progid in ("Word.Application", "Excel.Application", "PowerPoint.Application"))
        except ImportError:
            wps_present = office_present = False
        report["suites"] = {
            "libreoffice": lo_check(soffice, files, temp_root, args.output.with_suffix(".renders")) if len(files) == len(INPUTS) else result("skipped", reason="all three synthetic inputs must pass preflight"),
            "openxml_sdk": openxml_check(dotnet, files, temp_root) if len(files) == len(INPUTS) else result("skipped", reason="all three synthetic inputs must pass preflight"),
            "wps_com": result("skipped", installed=wps_present, reason="not launched: COM shares the interactive Windows profile; no private Windows user profile was provisioned"),
            "microsoft_office_com": result("skipped", installed=office_present, reason="not launched: COM shares the interactive Windows profile; no private Windows user profile was provisioned"),
        }
    report["finished_at_epoch"] = time.time()
    suite_results = report["suites"]
    input_results = report["inputs"]
    failed = any(item.get("status") != "pass" for item in input_results.values())
    failed = failed or any(item.get("status") == "fail" for item in suite_results.values())
    # A parser-only preflight is not office-suite interop evidence. Require at
    # least one real independent validator to pass so an all-skipped report
    # cannot be mistaken for a successful run.
    validator_passed = any(item.get("status") == "pass" for item in suite_results.values())
    report["status"] = "fail" if failed or not validator_passed else "pass"
    if not validator_passed:
        report["status_reason"] = "no independent office-suite or Open XML validator produced a passing result"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 1 if report["status"] == "fail" else 0


if __name__ == "__main__":
    raise SystemExit(main())
