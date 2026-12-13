import { MAX_HISTORY_REPORT_RECORDS } from "../src/domain.js";

export const MAX_FORECAST_SERIES = 4_000;
export const MAX_FORECAST_HISTORY_ROWS = MAX_HISTORY_REPORT_RECORDS;
export const FORECAST_TIMEOUT_MS = 60_000;
export const FORECAST_SCOPE_LIMIT_ERROR =
  "The selected store exceeds forecast limits of 4,000 product series or 1,500,000 dated sales rows. Narrow the forecast scope and retry.";
export const FORECAST_TIME_LIMIT_ERROR =
  "Forecast exceeded its 60-second time limit. Narrow the history or series and retry.";

export function getForecastScopeLimitError(
  seriesCount: number,
  historyRows: number,
): string | null {
  return seriesCount > MAX_FORECAST_SERIES || historyRows > MAX_FORECAST_HISTORY_ROWS
    ? FORECAST_SCOPE_LIMIT_ERROR
    : null;
}

export function isForecastTimedOut(startedAtMs: number, nowMs: number): boolean {
  return nowMs - startedAtMs >= FORECAST_TIMEOUT_MS;
}
