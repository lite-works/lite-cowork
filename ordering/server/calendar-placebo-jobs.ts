import { randomUUID } from "node:crypto";
import type { CalendarPlaceboJob, Dataset } from "../src/domain.js";
import {
  runCalendarPlaceboBacktest,
  type CalendarPlaceboProgress,
  type HistorySeriesSource,
} from "./global-forecast.js";
import { runForecastModelWorker } from "./global-forecast-worker.js";

const PERMUTATIONS = 19;
const SEED = 20_261_020;
const JOB_TIMEOUT_MS = 20 * 60_000;

interface RecordEntry {
  job: CalendarPlaceboJob;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
}

/** One bounded, memory-only diagnostic. It never produces or changes an order. */
export class CalendarPlaceboRunner {
  private record: RecordEntry | null = null;

  start(dataset: Dataset, horizonDays: number, historySource?: HistorySeriesSource): CalendarPlaceboJob {
    if (this.record && ["queued", "running"].includes(this.record.job.status))
      throw new Error("A calendar placebo experiment is already running.");
    if (!dataset.calendar?.length)
      throw new Error("Import a store event calendar before running this experiment.");
    if (!historySource && !dataset.history?.length)
      throw new Error("Import historical sales before running this experiment.");

    const job: CalendarPlaceboJob = {
      id: randomUUID(),
      status: "queued",
      completedFits: 0,
      totalFits: 0,
      currentOrigin: null,
      currentVariant: null,
      currentPermutation: null,
      result: null,
      error: null,
    };
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      if (this.record?.job.id === job.id && ["queued", "running"].includes(job.status)) {
        job.status = "failed";
        job.error = "The experiment exceeded its 20-minute limit. No partial result was retained.";
      }
    }, JOB_TIMEOUT_MS);
    this.record = { job, controller, timer };
    const history = historySource ?? structuredClone(dataset.history ?? []);
    const calendar = structuredClone(dataset.calendar);
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      job.status = "running";
      void runCalendarPlaceboBacktest(
        history,
        { horizonDays, calendar, permutations: PERMUTATIONS, seed: SEED },
        runForecastModelWorker,
        controller.signal,
        (progress: CalendarPlaceboProgress) => {
          if (this.record?.job.id !== job.id || controller.signal.aborted) return;
          job.completedFits = progress.completedFits;
          job.totalFits = progress.totalFits;
          job.currentOrigin = progress.originDate;
          job.currentVariant = progress.variant;
          job.currentPermutation = progress.permutation;
        },
      ).then((result) => {
        if (this.record?.job.id !== job.id || controller.signal.aborted) return;
        job.result = result;
        job.status = result.status === "diagnostic-only" ? "completed" : "failed";
        if (job.status === "failed") job.error = "This history cannot support a complete calendar placebo result.";
      }).catch(() => {
        if (this.record?.job.id !== job.id || controller.signal.aborted) return;
        job.status = "failed";
        job.result = null;
        job.error = "The local forecasting experiment failed. No partial result was retained.";
      }).finally(() => clearTimeout(timer));
    });
    return structuredClone(job);
  }

  get(id: string): CalendarPlaceboJob | null {
    return this.record?.job.id === id ? structuredClone(this.record.job) : null;
  }

  cancel(id: string): boolean {
    const record = this.record;
    if (!record || record.job.id !== id || !["queued", "running"].includes(record.job.status))
      return false;
    clearTimeout(record.timer);
    record.controller.abort();
    record.job.status = "cancelled";
    record.job.result = null;
    return true;
  }

  clear() {
    if (!this.record) return;
    clearTimeout(this.record.timer);
    this.record.controller.abort();
    this.record.job.status = "cancelled";
    this.record.job.result = null;
    this.record = null;
  }
}
