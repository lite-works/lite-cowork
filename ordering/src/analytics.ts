import type { DemandObservation } from "./domain.js";

const DAY_MS = 86_400_000;
const MIN_PATTERN_DAYS = 56;
const MIN_DEMAND_EVENTS = 8;
const ADI_CUTOFF = 1.32;
const CV2_CUTOFF = 0.49;

export type DemandPattern =
  | "smooth"
  | "erratic"
  | "intermittent"
  | "lumpy"
  | "zero-demand"
  | "unclassified";

export interface HistorySeriesAnalytics {
  store: string;
  sku: string;
  name: string;
  from: string;
  to: string;
  rows: number;
  units: number;
  calendarDays: number;
  coveragePercent: number;
  cleanDays: number;
  cleanCoveragePercent: number;
  stockoutKnown: number;
  stockoutDays: number;
  promotionKnown: number;
  promotionDays: number;
  previous28Units: number | null;
  latest28Units: number | null;
  recentChangePercent: number | null;
  recentTrendStatus: "scored" | "no-prior-demand" | "insufficient-clean-history";
  patternFrom: string | null;
  patternTo: string | null;
  patternDays: number;
  adi: number | null;
  cv2: number | null;
  pattern: DemandPattern;
  weeklyIndices: Array<number | null>;
  annualIndices: Array<number | null>;
  annualFrom: string | null;
  annualTo: string | null;
}

export interface HistoryAnalytics {
  rows: number;
  stores: number;
  series: number;
  units: number;
  from: string;
  to: string;
  stockoutFlags: number;
  cleanDays: number;
  patterns: Record<DemandPattern, number>;
  seriesRows: HistorySeriesAnalytics[];
}

function dateMillis(value: string): number {
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value)
    throw new Error(`Invalid history date: ${value}`);
  return timestamp;
}

function isClean(row: DemandObservation): boolean {
  return row.stockout === false && row.promotion === false;
}

function makeSeries(rows: DemandObservation[]): HistorySeriesAnalytics {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const firstTime = dateMillis(first.date);
  const lastTime = dateMillis(last.date);
  const calendarDays = Math.floor((lastTime - firstTime) / DAY_MS) + 1;
  const dateMap = new Map(sorted.map((row) => [row.date, row]));
  if (dateMap.size !== sorted.length)
    throw new Error(`Duplicate history date for ${first.store} / ${first.sku}.`);

  const cleanRows = sorted.filter(isClean);
  const cleanByDate = (start: number, length: number): DemandObservation[] | null => {
    const selected: DemandObservation[] = [];
    for (let offset = 0; offset < length; offset += 1) {
      const date = new Date(start + offset * DAY_MS).toISOString().slice(0, 10);
      const row = dateMap.get(date);
      if (!row || !isClean(row)) return null;
      selected.push(row);
    }
    return selected;
  };

  let previous28Units: number | null = null;
  let latest28Units: number | null = null;
  let recentChangePercent: number | null = null;
  let recentTrendStatus: HistorySeriesAnalytics["recentTrendStatus"] = "insufficient-clean-history";
  const recent56 = sorted.length >= 56 ? cleanByDate(lastTime - 55 * DAY_MS, 56) : null;
  if (recent56) {
    previous28Units = recent56.slice(0, 28).reduce((sum, row) => sum + row.unitsSold, 0);
    latest28Units = recent56.slice(28).reduce((sum, row) => sum + row.unitsSold, 0);
    if (previous28Units > 0) {
      recentChangePercent = (latest28Units - previous28Units) / previous28Units;
      recentTrendStatus = "scored";
    } else {
      recentTrendStatus = "no-prior-demand";
    }
  }

  const cleanRuns: DemandObservation[][] = [];
  let cleanRun: DemandObservation[] = [];
  for (const row of sorted) {
    const previous = cleanRun[cleanRun.length - 1];
    if (!isClean(row) || (previous && dateMillis(row.date) - dateMillis(previous.date) !== DAY_MS)) {
      if (cleanRun.length) cleanRuns.push(cleanRun);
      cleanRun = [];
    }
    if (isClean(row)) cleanRun.push(row);
  }
  if (cleanRun.length) cleanRuns.push(cleanRun);
  const latestCleanRun = cleanRuns[cleanRuns.length - 1] ?? [];
  const patternWindow = latestCleanRun.length >= MIN_PATTERN_DAYS ? latestCleanRun : [];
  const patternFrom = patternWindow[0]?.date ?? null;
  const patternTo = patternWindow[patternWindow.length - 1]?.date ?? null;
  const patternDays = patternWindow.length;
  const positive = patternWindow.map((row) => row.unitsSold).filter((units) => units > 0);
  let adi: number | null = null;
  let cv2: number | null = null;
  let pattern: DemandPattern = "unclassified";
  if (patternWindow.length >= MIN_PATTERN_DAYS) {
    if (!positive.length) {
      pattern = "zero-demand";
    } else if (positive.length >= MIN_DEMAND_EVENTS) {
      // SBC's ADI is total observed clean periods divided by positive periods, matching its 1.32 cutoff.
      adi = patternWindow.length / positive.length;
      const positiveMean = positive.reduce((sum, value) => sum + value, 0) / positive.length;
      const sampleVariance = positive.reduce(
        (sum, value) => sum + (value - positiveMean) ** 2,
        0,
      ) / (positive.length - 1);
      cv2 = sampleVariance / positiveMean ** 2;
      const infrequent = adi >= ADI_CUTOFF;
      const variable = cv2 >= CV2_CUTOFF;
      pattern = infrequent
        ? variable ? "lumpy" : "intermittent"
        : variable ? "erratic" : "smooth";
    }
  }

  const weeklyIndices = Array<number | null>(7).fill(null);
  const weeklyWindow = recent56;
  if (weeklyWindow) {
    const total = weeklyWindow.reduce((sum, row) => sum + row.unitsSold, 0);
    const overallMean = total / weeklyWindow.length;
    if (overallMean > 0) {
      const sums = Array<number>(7).fill(0);
      const counts = Array<number>(7).fill(0);
      for (const row of weeklyWindow) {
        const weekday = new Date(dateMillis(row.date)).getUTCDay();
        sums[weekday] += row.unitsSold;
        counts[weekday] += 1;
      }
      for (let weekday = 0; weekday < 7; weekday += 1) {
        if (counts[weekday] === 8)
          weeklyIndices[weekday] = sums[weekday] / counts[weekday] / overallMean;
      }
    }
  }

  const annualIndices = Array<number | null>(12).fill(null);
  let annualWindow: DemandObservation[] = [];
  for (const run of [...cleanRuns].reverse()) {
    const startIndex = run.findIndex((row) => new Date(dateMillis(row.date)).getUTCDate() === 1);
    let endIndex = -1;
    for (let index = run.length - 1; index >= 0; index -= 1) {
      const date = new Date(dateMillis(run[index].date));
      if (date.getUTCDate() === new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()) {
        endIndex = index;
        break;
      }
    }
    if (startIndex < 0 || endIndex < startIndex) continue;
    const candidate = run.slice(startIndex, endIndex + 1);
    const first = new Date(dateMillis(candidate[0].date));
    const last = new Date(dateMillis(candidate[candidate.length - 1].date));
    const months = (last.getUTCFullYear() - first.getUTCFullYear()) * 12 +
      last.getUTCMonth() - first.getUTCMonth() + 1;
    if (months >= 24) {
      annualWindow = candidate;
      break;
    }
  }
  const annualFirstTime = annualWindow.length ? dateMillis(annualWindow[0].date) : null;
  const annualLastTime = annualWindow.length ? dateMillis(annualWindow[annualWindow.length - 1].date) : null;
  const firstDate = new Date(annualFirstTime ?? firstTime);
  const lastDate = new Date(annualLastTime ?? lastTime);
  const completeMonthBounds = firstDate.getUTCDate() === 1 &&
    lastDate.getUTCDate() === new Date(Date.UTC(lastDate.getUTCFullYear(), lastDate.getUTCMonth() + 1, 0)).getUTCDate();
  const monthCount =
    (lastDate.getUTCFullYear() - firstDate.getUTCFullYear()) * 12 +
    lastDate.getUTCMonth() - firstDate.getUTCMonth() + 1;
  let annualFrom: string | null = null;
  let annualTo: string | null = null;
  if (annualWindow.length && completeMonthBounds && monthCount >= 24) {
    annualFrom = annualWindow[0].date;
    annualTo = annualWindow[annualWindow.length - 1].date;
    const byMonthYear = Array.from({ length: 12 }, () => new Map<number, { units: number; days: number }>());
    let totalUnits = 0;
    for (const row of annualWindow) {
      const rowDate = new Date(dateMillis(row.date));
      const month = rowDate.getUTCMonth();
      const year = rowDate.getUTCFullYear();
      const current = byMonthYear[month].get(year) ?? { units: 0, days: 0 };
      current.units += row.unitsSold;
      current.days += 1;
      byMonthYear[month].set(year, current);
      totalUnits += row.unitsSold;
    }
    const overallDailyMean = totalUnits / annualWindow.length;
    if (overallDailyMean > 0) {
      for (let month = 0; month < 12; month += 1) {
        const years = [...byMonthYear[month].values()];
        if (years.length >= 2) {
          const meanDailyDemand = years.reduce((sum, value) => sum + value.units / value.days, 0) / years.length;
          annualIndices[month] = meanDailyDemand / overallDailyMean;
        }
      }
    }
  }

  return {
    store: first.store,
    sku: first.sku,
    name: first.name,
    from: first.date,
    to: last.date,
    rows: sorted.length,
    units: sorted.reduce((sum, row) => sum + row.unitsSold, 0),
    calendarDays,
    coveragePercent: sorted.length / calendarDays,
    cleanDays: cleanRows.length,
    cleanCoveragePercent: cleanRows.length / calendarDays,
    stockoutKnown: sorted.filter((row) => row.stockout !== null).length,
    stockoutDays: sorted.filter((row) => row.stockout === true).length,
    promotionKnown: sorted.filter((row) => row.promotion !== null).length,
    promotionDays: sorted.filter((row) => row.promotion === true).length,
    previous28Units,
    latest28Units,
    recentChangePercent,
    recentTrendStatus,
    patternFrom,
    patternTo,
    patternDays,
    adi,
    cv2,
    pattern,
    weeklyIndices,
    annualIndices,
    annualFrom,
    annualTo,
  };
}

export function analyzeDemandSeries(series: Iterable<DemandObservation[]>): HistoryAnalytics {
  let rows = 0;
  let units = 0;
  let stockoutFlags = 0;
  let from = "";
  let to = "";
  const stores = new Set<string>();
  const seriesRows: HistorySeriesAnalytics[] = [];
  for (const observations of series) {
    if (!observations.length) continue;
    for (const row of observations) {
      dateMillis(row.date);
      if (!Number.isFinite(row.unitsSold) || row.unitsSold < 0)
        throw new Error("Historical units sold must be a non-negative number.");
      rows += 1;
      units += row.unitsSold;
      stockoutFlags += row.stockout === true ? 1 : 0;
      stores.add(row.store);
      if (!from || row.date < from) from = row.date;
      if (!to || row.date > to) to = row.date;
    }
    seriesRows.push(makeSeries(observations));
  }
  seriesRows.sort(
    (a, b) => b.units - a.units || a.store.localeCompare(b.store) || a.sku.localeCompare(b.sku),
  );
  const patterns: HistoryAnalytics["patterns"] = {
    smooth: 0,
    erratic: 0,
    intermittent: 0,
    lumpy: 0,
    "zero-demand": 0,
    unclassified: 0,
  };
  for (const series of seriesRows) patterns[series.pattern] += 1;
  return {
    rows,
    stores: stores.size,
    series: seriesRows.length,
    units,
    from,
    to,
    stockoutFlags,
    cleanDays: seriesRows.reduce((sum, row) => sum + row.cleanDays, 0),
    patterns,
    seriesRows,
  };
}

export function analyzeDemandHistory(observations: DemandObservation[]): HistoryAnalytics {
  const grouped = new Map<string, DemandObservation[]>();
  for (const row of observations) {
    const key = JSON.stringify([row.store, row.sku]);
    const rows = grouped.get(key) ?? [];
    rows.push(row);
    grouped.set(key, rows);
  }
  return analyzeDemandSeries(grouped.values());
}
