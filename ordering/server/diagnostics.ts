import { createHash, randomUUID } from "node:crypto";
import {
  liveAnalysis,
  runtimeConfiguration,
  assertAgentResultCurrent,
  type AnalysisOptions,
} from "./agent.js";
import { calculate } from "./rules.js";
import type { Dataset, Settings, Store, DiagnosticJob } from "../src/domain.js";
import type { Language } from "../src/i18n.js";

interface Request {
  dataset: Dataset;
  store: Store;
  settings: Settings;
  list: "regular" | "lto";
  language: Language;
}
interface Record {
  job: DiagnosticJob;
  request: Request;
  controller: AbortController;
}
interface Options {
  run?: typeof liveAnalysis;
  enabled?: () => boolean;
  allowUploaded?: () => boolean;
  save?: (job: DiagnosticJob, assertCurrent: () => void) => Promise<void>;
  calculate?: typeof calculate;
}
export class DiagnosticRunner {
  private records = new Map<string, Record>();
  private queue: Record[] = [];
  private active: Record | null = null;
  constructor(private options: Options = {}) {}
  start(request: Request, retry = false): DiagnosticJob {
    let rows: ReturnType<typeof calculate> = [];
    let calculationError: string | null = null;
    try {
      rows = (this.options.calculate ?? calculate)(
        request.dataset,
        request.store,
        request.settings,
      ).filter((row) => row.list === request.list && row.blocked);
    } catch (error) {
      calculationError =
        error instanceof Error
          ? error.message.slice(0, 250)
          : "Calculation failed.";
    }
    const key = createHash("sha256")
      .update(
        JSON.stringify({
          dataset: request.dataset.id,
          store: request.store,
          settings: request.settings,
          list: request.list,
          language: request.language,
          evidence: rows.map((row) => row.id),
          calculationError,
        }),
      )
      .digest("hex");
    const existing = this.records.get(key);
    if (
      existing &&
      !(retry && existing.job.status === "failed" && existing.job.attempt < 2)
    )
      return structuredClone(existing.job);
    const job: DiagnosticJob = {
      id: randomUUID(),
      status: "queued",
      store: request.store,
      list: request.list,
      issueCount: calculationError ? 1 : rows.length,
      attempt: (existing?.job.attempt ?? 0) + 1,
      toolCalls: [],
      result: null,
      error: null,
    };
    if (!rows.length && !calculationError) job.status = "not-needed";
    else if (!(this.options.enabled?.() ?? runtimeConfiguration().enabled)) {
      job.status = "disabled";
      job.error = "Automatic AI service diagnosis is disabled for this process.";
    } else if (!request.dataset.synthetic && !this.options.allowUploaded?.()) {
      job.status = "disabled";
      job.error =
        "Allow uploaded report analysis before AI service can inspect these records.";
    }
    // Keep one run per issue fingerprint. Configuration changes can unlock a
    // disabled job; polling and renders never retry failed inference.
    const record: Record = {
      job,
      request: structuredClone(request),
      controller: new AbortController(),
    };
    this.records.set(key, record);
    if (this.records.size > 24) {
      for (const [oldKey, old] of this.records) {
        if (!["queued", "running"].includes(old.job.status)) {
          this.records.delete(oldKey);
          break;
        }
      }
    }
    if (job.status === "queued") {
      if (this.queue.length >= 3) {
        job.status = "failed";
        job.error =
          "Diagnostic queue is full. Wait for the current check, then retry.";
      } else {
        this.queue.push(record);
        queueMicrotask(() => this.pump());
      }
    }
    return structuredClone(job);
  }
  get(id: string) {
    const record = [...this.records.values()].find(
      (record) => record.job.id === id,
    );
    return record ? structuredClone(record.job) : null;
  }
  clear() {
    for (const record of this.records.values()) {
      record.controller.abort();
      if (["queued", "running"].includes(record.job.status))
        record.job.status = "cancelled";
    }
    this.records.clear();
    this.queue = [];
  }
  private pump() {
    if (this.active) return;
    const record = this.queue.shift();
    if (!record) return;
    this.active = record;
    record.job.status = "running";
    const { dataset, store, settings, list, language } = record.request;
    const options: AnalysisOptions = {
      purpose: "diagnosis",
      signal: record.controller.signal,
      allowUploaded: this.options.allowUploaded?.() ?? false,
      assertAccess: () => {
        if (!dataset.synthetic && !this.options.allowUploaded?.())
          throw new Error(
            "DATA_APPROVAL_REQUIRED: uploaded report analysis permission was withdrawn.",
          );
      },
      onTool: (tool) => {
        if (!record.controller.signal.aborted) record.job.toolCalls.push(tool);
      },
    };
    void (this.options.run ?? liveAnalysis)(
      dataset,
      store,
      settings,
      list,
      "Diagnose data blockers. Reproduce calculations and give concrete source-data checks and repair steps.",
      null,
      language,
      options,
    )
      .then(async (result) => {
        if (record.controller.signal.aborted) return;
        const assertCurrent = () => {
          if (record.controller.signal.aborted)
            throw new Error("AGENT_CANCELLED: diagnostic cancelled.");
          assertAgentResultCurrent(result);
        };
        assertCurrent();
        const completed: DiagnosticJob = {
          ...record.job,
          result,
          status: "completed",
        };
        await this.options.save?.(structuredClone(completed), assertCurrent);
        assertCurrent();
        if (!record.controller.signal.aborted)
          Object.assign(record.job, completed);
      })
      .catch((error: unknown) => {
        if (record.controller.signal.aborted) return;
        record.job.status = "failed";
        record.job.result = null;
        record.job.error =
          error instanceof Error ? error.message : "AI service diagnosis failed.";
      })
      .finally(() => {
        this.active = null;
        this.pump();
      });
  }
}
