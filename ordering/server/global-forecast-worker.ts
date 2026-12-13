import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import type { GlobalForecastRequest } from "./global-forecast.js";

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_STDOUT_BYTES = 1_000_000;
const MAX_STDERR_BYTES = 64 * 1024;
const WORKER_TIMEOUT_MS = 600_000;

export class ForecastWorkerUnavailableError extends Error {
  constructor() {
    super("The local forecasting experiment is unavailable.");
    this.name = "ForecastWorkerUnavailableError";
  }
}

/** Runs the fixed local model worker with a minimal inherited environment. */
export function runForecastModelWorker(
  request: GlobalForecastRequest,
  signal?: AbortSignal,
): Promise<number[]> {
  const python = process.env.CELLAR_FORECAST_PYTHON;
  const worker = process.env.CELLAR_FORECAST_WORKER;
  if (!python || !worker || signal?.aborted)
    return Promise.reject(new ForecastWorkerUnavailableError());

  const input = Buffer.from(
    JSON.stringify({
      training_features: request.training_features,
      targets: request.targets,
      prediction_features: request.prediction_features,
      categorical_feature_indices: request.categorical_feature_indices,
    }),
    "utf8",
  );
  if (input.byteLength > MAX_INPUT_BYTES)
    return Promise.reject(new ForecastWorkerUnavailableError());

  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const system32 = resolve(systemRoot, "System32");
  const pythonPath = resolve(python);
  const workerPath = resolve(worker);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? system32,
    PYTHONHASHSEED: "0",
    PYTHONIOENCODING: "utf-8",
    PYTHONNOUSERSITE: "1",
    LILE_ORDERING_WORKERS_DIR: process.env.LILE_ORDERING_WORKERS_DIR,
  };
  for (const name of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles"])
    if (process.env[name]) env[name] = process.env[name];

  return new Promise((resolveResult, rejectResult) => {
    let settled = false;
    let stdout = Buffer.alloc(0);
    let stderrBytes = 0;
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", fail);
      child.kill();
      rejectResult(new ForecastWorkerUnavailableError());
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(pythonPath, ["-I", "-X", "utf8", workerPath], {
        cwd: dirname(pythonPath),
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      rejectResult(new ForecastWorkerUnavailableError());
      return;
    }
    const timer = setTimeout(fail, WORKER_TIMEOUT_MS);
    signal?.addEventListener("abort", fail, { once: true });
    if (!child.stdin || !child.stdout || !child.stderr) {
      fail();
      return;
    }
    child.once("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (stdout.byteLength + chunk.byteLength > MAX_STDOUT_BYTES) return fail();
      stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled) return;
      stderrBytes += chunk.byteLength;
      if (stderrBytes > MAX_STDERR_BYTES) fail();
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", fail);
      try {
        if (code !== 0) throw new Error("worker exit");
        const text = stdout.toString("utf8").trim();
        if (!text || text.includes("\n") || text.includes("\r"))
          throw new Error("worker protocol");
        const payload = JSON.parse(text) as {
          protocol_version?: unknown;
          prediction_rows?: unknown;
          predictions?: unknown;
          error?: unknown;
        };
        if (
          payload.protocol_version !== 1 ||
          payload.prediction_rows !== request.prediction_features.length ||
          !Array.isArray(payload.predictions) ||
          payload.predictions.length !== request.prediction_features.length ||
          payload.predictions.some(
            (value) => typeof value !== "number" || !Number.isFinite(value) || value < 0,
          )
        )
          throw new Error("worker response");
        resolveResult(payload.predictions as number[]);
      } catch {
        rejectResult(new ForecastWorkerUnavailableError());
      }
    });
    child.stdin.on("error", fail);
    child.stdin.end(input);
  });
}
