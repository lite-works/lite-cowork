# Optional local OCR and forecast workers

Lite Cowork can run the adapted liquor ordering OCR and experimental LightGBM forecast in a small, on-demand Docker Desktop image. This is optional: the rest of Lite Cowork does not require it. No separate Python, PaddleOCR, or Tesseract installation is needed on Windows.

## Requirements and setup

- Windows 10 or 11, x64.
- Docker Desktop with its Linux engine and the `desktop-linux` Docker context selected and available.
- Internet access for the first image build only. That build fetches the pinned PyPI wheels and Debian packages. Subsequent worker runs use the local image and have no network access.
- The Lite Cowork setup must place `lile-worker.exe`, `Dockerfile`, `requirements.txt`, `ocr.py`, and `forecast.py` together in `ordering\workers`. The Docker build context excludes the Go source and executable.

Build the Windows adapter from the Lite Cowork repository root:

```powershell
go build -o .\ordering\workers\lile-worker.exe .\ordering\workers\runner
```

The application can prepare the image before its short worker requests by running:

```powershell
& .\ordering\workers\lile-worker.exe --ensure
```

This builds and caches `lile-ordering-workers:r1` beside the executable’s scripts. The first build can take several minutes. It uses Docker’s normal image build network to obtain fixed package versions. To remove this optional runtime later, remove that image with `docker --context desktop-linux image rm lile-ordering-workers:r1`; the app and its local data are unaffected.

## Invocation contract

The executable accepts the same arguments Node uses for Python, so the caller can set both `CELLAR_OCR_PYTHON` and `CELLAR_FORECAST_PYTHON` to the absolute path of `lile-worker.exe`. Keep the existing worker-script paths in `CELLAR_OCR_WORKER` and `CELLAR_FORECAST_WORKER`.

OCR invocation from PowerShell, using one input file as a controlled example:

```powershell
Get-Content -LiteralPath .\fixtures\scanned-report.pdf -AsByteStream -Raw |
  & .\ordering\workers\lile-worker.exe -I -X utf8 (Resolve-Path .\ordering\workers\ocr.py) pdf
```

The caller must pass the PDF, PNG, or JPEG bytes to stdin and the matching kind after the script path. The worker writes one UTF-8 JSON object to stdout: `{ "pages": [[{"text":"...","x":0,"xEnd":20,"y":-5,"confidence":0.95}]] }`. Coordinates are PDF points from the top-left origin, with `y` negative, matching the liquor PDF parser. Recognition confidence is normalized to 0–1. The existing parser’s 0.80 confidence requirement and row/table review gates remain in force. Low-confidence scans fail the import so the caller can request a clearer source; the worker does not create inventory or place orders.

Forecast invocation sends one JSON request to stdin and receives one JSON response on stdout:

```powershell
$request = '{"training_features":[[0,1],[1,2],[2,3]],"targets":[1,2,3],"prediction_features":[[3,4]],"categorical_feature_indices":[0]}'
$request | & .\ordering\workers\lile-worker.exe -I -X utf8 (Resolve-Path .\ordering\workers\forecast.py)
```

The response has `protocol_version: 1`, `prediction_rows`, and non-negative finite `predictions`. The adapted worker keeps the source’s CPU-only limits, deterministic seed, and bounded input validation.

## Isolation and diagnostics

The adapter starts each worker with `docker --context desktop-linux run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges`, CPU and memory limits, and UID 10001. It passes only stdin/stdout/stderr and fixed worker arguments. There are no host directory mounts, host environment variables, keys, or model endpoints in the task container. Runtime requests cannot download models or packages.

If Docker is unavailable, start Docker Desktop and confirm `docker --context desktop-linux info` works. If the initial build fails, inspect its error, restore internet access for image setup, and retry `lile-worker.exe --ensure`. If OCR reports an unreadable scan, confirm the input type and page/image limits, then use a clearer scan; it does not emit the scanned content in diagnostics. Forecast validation errors are returned as JSON with a non-zero exit code. The image build and worker protocol can be checked locally with:

```powershell
go test .\ordering\workers\runner
```

The real OCR and forecast smoke test should use an explicitly generated synthetic PDF/PNG and synthetic forecast rows. It must never use customer data. The worker image is optional and is not built until `--ensure` or an OCR/forecast call is made.
