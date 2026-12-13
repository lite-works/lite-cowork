import {
  forecastCandidates,
  type DemandObservation,
  type ForecastCandidate,
  type PrequentialHorizonBoundRow,
  type PrequentialUpperBoundRow,
} from "../src/domain.js";

const DAY_MS = 86_400_000;
const VELOCITY_WINDOW_DAYS = 56;
export const MAX_VELOCITY_RATE_ROWS = 100_000;
export const MIN_PREQUENTIAL_ORIGINS = 30;
const MIN_PER_SKU_CAPTURE_ORIGINS = 5;
const PREQUENTIAL_TARGET_CAPTURE = 0.8;

export type VelocityTier = "low" | "medium" | "high";

export interface TrainingRate {
  store: string;
  sku: string;
  originDate: string;
  trainingWindowStartDate: string;
  trainingWindowEndDate: string;
  meanUnitsPerDay: number;
}

export interface OuterResidual {
  store: string;
  sku: string;
  originDate: string;
  model: ForecastCandidate;
  seasonalPeriodDays: 7 | 365;
  leadDay: number;
  actual: number;
  forecast: number;
}

export interface CurrentHorizonDemandMargin {
  status: "ready" | "withheld";
  model: ForecastCandidate;
  seasonalPeriodDays: 7 | 365;
  tier: VelocityTier | null;
  marginUnits: number | null;
  calibrationOrigins: number;
  calibrationWindows: number;
  holdoutOrigins: number;
  holdoutCapture: number | null;
  reason: string | null;
}

export interface ResidualProfileRow {
  tier: VelocityTier;
  leadDay: number;
  sampleCount: number;
  seriesCount: number;
  originCount: number;
  meanBias: number;
  p50AbsoluteError: number | null;
  p80AbsoluteError: number | null;
  p90AbsoluteError: number | null;
  quantileStatus: "scored" | "too-few-samples";
}

export interface ResidualProfile {
  matchedResidualRows: number;
  unmatchedResidualRows: number;
  minimumQuantileSamples: number;
  rows: ResidualProfileRow[];
}

function key(...parts: string[]): string {
  return JSON.stringify(parts);
}

function dateTimestamp(value: string): number {
  const time = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value)
    throw new Error("Residual profile contains an invalid date.");
  return time;
}

function nearestRank(sorted: number[], probability: number): number {
  if (!sorted.length || !Number.isFinite(probability) || probability <= 0 || probability > 1)
    throw new Error("Nearest-rank quantiles require non-empty values and a probability in (0, 1].");
  return sorted[Math.max(0, Math.ceil(probability * sorted.length) - 1)];
}

/** Estimates selected SKUs from one pooled, earlier-window pass over store history. */
export function estimateCurrentHorizonDemandMargins(
  trainingRates: TrainingRate[],
  residuals: OuterResidual[],
  evaluations: PrequentialHorizonBoundRow[],
  input: { store: string; targets: Array<{ sku: string; model: ForecastCandidate; seasonalPeriodDays: 7 | 365 }>; currentOriginDate: string; horizonDays: number; minimumOrigins?: number },
): Map<string, CurrentHorizonDemandMargin> {
  const minimumOrigins = input.minimumOrigins ?? MIN_PREQUENTIAL_ORIGINS;
  if (!Number.isInteger(input.horizonDays) || input.horizonDays < 1 || input.horizonDays > 90 ||
      !Number.isInteger(minimumOrigins) || minimumOrigins < 1 || !input.store.trim() ||
      input.targets.some((target) => !target.sku.trim() || !forecastCandidates.includes(target.model) || ![7, 365].includes(target.seasonalPeriodDays)))
    throw new Error("Current horizon margins require valid series, horizon and support floor.");
  const currentTimestamp = dateTimestamp(input.currentOriginDate);
  const { tiers } = velocityTierLookup(trainingRates);
  const windowsByGroup = new Map<string, Array<{ originTimestamp: number; originDate: string; error: number }>>();
  const grouped = new Map<string, OuterResidual[]>();
  const seen = new Set<string>();
  for (const row of residuals) {
    const timestamp = dateTimestamp(row.originDate);
    if (!row.store.trim() || !row.sku.trim() || !forecastCandidates.includes(row.model) || ![7, 365].includes(row.seasonalPeriodDays) ||
        !Number.isInteger(row.leadDay) || row.leadDay < 1 || row.leadDay > input.horizonDays ||
        !Number.isFinite(row.actual) || row.actual < 0 || !Number.isFinite(row.forecast) || row.forecast < 0)
      throw new Error("Current horizon margin contains an invalid outer residual.");
    const residualKey = key(row.store, row.sku, row.originDate, String(row.leadDay));
    if (seen.has(residualKey)) throw new Error("Current horizon margin contains duplicate outer residuals.");
    seen.add(residualKey);
    if (row.store !== input.store || timestamp >= currentTimestamp) continue;
    const seriesOriginKey = key(row.store, row.sku, row.originDate);
    const rows = grouped.get(seriesOriginKey) ?? [];
    rows.push(row);
    grouped.set(seriesOriginKey, rows);
  }
  for (const rows of grouped.values()) {
    rows.sort((a, b) => a.leadDay - b.leadDay);
    const first = rows[0];
    if (rows.length !== input.horizonDays || rows.some((row, index) => row.leadDay !== index + 1)) continue;
    const tier = tiers.get(key(first.store, first.sku, first.originDate));
    if (!tier) continue;
    const error = rows.reduce((sum, row) => sum + row.actual - row.forecast, 0);
    const procedures = new Set(rows.map((row) => key(row.model, String(row.seasonalPeriodDays))));
    for (const procedure of procedures) {
      const [model, period] = JSON.parse(procedure) as [ForecastCandidate, string];
      const groupKey = key(model, period, tier);
      const windows = windowsByGroup.get(groupKey) ?? [];
      windows.push({ originTimestamp: dateTimestamp(first.originDate), originDate: first.originDate, error });
      windowsByGroup.set(groupKey, windows);
    }
  }
  const summaries = new Map<string, { errors: number[]; origins: number; windows: number; overlap: boolean }>();
  for (const [groupKey, windows] of windowsByGroup) {
    windows.sort((a, b) => a.originTimestamp - b.originTimestamp);
    const originTimestamps = [...new Set(windows.map((window) => window.originTimestamp))];
    let overlap = false;
    for (let index = 1; index < originTimestamps.length; index += 1) {
      if (originTimestamps[index] - originTimestamps[index - 1] < input.horizonDays * DAY_MS) overlap = true;
    }
    summaries.set(groupKey, {
      errors: windows.map((window) => window.error).sort((a, b) => a - b),
      origins: new Set(windows.map((window) => window.originDate)).size,
      windows: windows.length,
      overlap,
    });
  }
  const result = new Map<string, CurrentHorizonDemandMargin>();
  for (const target of input.targets) {
    const tier = tiers.get(key(input.store, target.sku, input.currentOriginDate)) ?? null;
    const evaluation = tier
      ? evaluations.find((row) => row.model === target.model && row.seasonalPeriodDays === target.seasonalPeriodDays && row.tier === tier && row.horizonDays === input.horizonDays)
      : undefined;
    const summary = tier ? summaries.get(key(target.model, String(target.seasonalPeriodDays), tier)) : undefined;
    const calibrationOrigins = summary?.origins ?? 0;
    const calibrationWindows = summary?.windows ?? 0;
    const holdoutOrigins = evaluation?.scoredTestOrigins ?? 0;
    const holdoutCapture = evaluation?.observedCapture ?? null;
    let reason: string | null = null;
    if (!tier) reason = "A current origin-local 56-day clean-history velocity tier is unavailable.";
    else if (!evaluation || evaluation.status !== "scored" || evaluation.calibrationOriginsMin < minimumOrigins ||
        evaluation.scoredTestOrigins < minimumOrigins || evaluation.observedCapture === null)
      reason = "The selected model and current velocity tier lack minimum prequential calibration and holdout support.";
    else if (evaluation.observedCapture < 0.7)
      reason = "The scenario failed its 70% minimum historical holdout capture screen.";
    else if (summary?.overlap)
      reason = "Historical calibration windows overlap, so the residual margin is withheld.";
    else if (!summary || summary.origins < minimumOrigins || summary.windows < minimumOrigins)
      reason = `Fewer than the required ${minimumOrigins} complete, earlier horizon residual windows are available.`;
    const ready = reason === null && summary !== undefined && evaluation !== undefined && tier !== null;
    result.set(key(input.store, target.sku, target.model, String(target.seasonalPeriodDays)), {
      status: ready ? "ready" : "withheld", model: target.model, seasonalPeriodDays: target.seasonalPeriodDays, tier,
      marginUnits: ready ? Math.max(0, nearestRank(summary.errors, 0.8)) : null,
      calibrationOrigins, calibrationWindows, holdoutOrigins, holdoutCapture, reason,
    });
  }
  return result;
}

/** Convenience wrapper for single-SKU diagnostics; request handlers use the batch variant. */
export function estimateCurrentHorizonDemandMargin(
  trainingRates: TrainingRate[], residuals: OuterResidual[], evaluations: PrequentialHorizonBoundRow[],
  input: { store: string; sku: string; model: ForecastCandidate; seasonalPeriodDays?: 7 | 365; currentOriginDate: string; horizonDays: number; minimumOrigins?: number },
): CurrentHorizonDemandMargin {
  return estimateCurrentHorizonDemandMargins(trainingRates, residuals, evaluations, {
    store: input.store, targets: [{ sku: input.sku, model: input.model, seasonalPeriodDays: input.seasonalPeriodDays ?? 7 }],
    currentOriginDate: input.currentOriginDate, horizonDays: input.horizonDays, minimumOrigins: input.minimumOrigins,
  }).get(key(input.store, input.sku, input.model, String(input.seasonalPeriodDays ?? 7)))!;
}

function velocityTierLookup(trainingRates: TrainingRate[]) {
  const rateBySeriesOrigin = new Map<string, TrainingRate>();
  const byStoreOrigin = new Map<string, TrainingRate[]>();
  for (const rate of trainingRates) {
    const origin = dateTimestamp(rate.originDate);
    const start = dateTimestamp(rate.trainingWindowStartDate);
    const end = dateTimestamp(rate.trainingWindowEndDate);
    if (start !== origin - VELOCITY_WINDOW_DAYS * DAY_MS || end !== origin - DAY_MS)
      throw new Error("Residual profile velocity tiers require the exact trailing 56 pre-origin calendar days.");
    if (!rate.store.trim() || !rate.sku.trim() || !Number.isFinite(rate.meanUnitsPerDay) || rate.meanUnitsPerDay < 0)
      throw new Error("Residual profile contains an invalid training rate.");
    const rateKey = key(rate.store, rate.sku, rate.originDate);
    if (rateBySeriesOrigin.has(rateKey)) throw new Error("Residual profile contains duplicate training rates.");
    rateBySeriesOrigin.set(rateKey, rate);
    const groupKey = key(rate.store, rate.originDate);
    const group = byStoreOrigin.get(groupKey) ?? [];
    group.push(rate);
    byStoreOrigin.set(groupKey, group);
  }

  const tiers = new Map<string, VelocityTier>();
  for (const rates of byStoreOrigin.values()) {
    const ordered = [...rates].sort((a, b) => a.meanUnitsPerDay - b.meanUnitsPerDay);
    const q33 = nearestRank(ordered.map((row) => row.meanUnitsPerDay), 1 / 3);
    const q67 = nearestRank(ordered.map((row) => row.meanUnitsPerDay), 2 / 3);
    for (const rate of ordered) {
      const tier: VelocityTier = rate.meanUnitsPerDay <= q33
        ? "low"
        : rate.meanUnitsPerDay <= q67 ? "medium" : "high";
      tiers.set(key(rate.store, rate.sku, rate.originDate), tier);
    }
  }
  return { rateBySeriesOrigin, tiers };
}

/** Builds relative, within-store velocity tiers from each origin's trailing clean history only. */
export function buildTrainingVelocityRates(
  observations: DemandObservation[],
  store: string,
  originDates: string[],
): { status: "ready" | "limits-exceeded"; rows: TrainingRate[] } {
  const bySku = new Map<string, Map<string, DemandObservation>>();
  for (const row of observations) {
    if (row.store !== store) continue;
    const rows = bySku.get(row.sku) ?? new Map<string, DemandObservation>();
    rows.set(row.date, row);
    bySku.set(row.sku, rows);
  }
  const uniqueOrigins = [...new Set(originDates)].sort();
  const rows: TrainingRate[] = [];
  for (const originDate of uniqueOrigins) {
    const origin = dateTimestamp(originDate);
    const trainingWindowStartDate = new Date(origin - VELOCITY_WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);
    const trainingWindowEndDate = new Date(origin - DAY_MS).toISOString().slice(0, 10);
    for (const [sku, byDate] of bySku) {
      let units = 0;
      let complete = true;
      for (let offset = VELOCITY_WINDOW_DAYS; offset > 0; offset -= 1) {
        const date = new Date(origin - offset * DAY_MS).toISOString().slice(0, 10);
        const observation = byDate.get(date);
        if (!observation || observation.stockout !== false || observation.promotion !== false) {
          complete = false;
          break;
        }
        units += observation.unitsSold;
      }
      if (!complete) continue;
      rows.push({
        store,
        sku,
        originDate,
        trainingWindowStartDate,
        trainingWindowEndDate,
        meanUnitsPerDay: units / VELOCITY_WINDOW_DAYS,
      });
      if (rows.length > MAX_VELOCITY_RATE_ROWS)
        return { status: "limits-exceeded", rows: [] };
    }
  }
  return { status: "ready", rows };
}

/** Summarizes nested outer-fold residuals without turning them into intervals or order inputs. */
export function summarizeResidualProfiles(
  trainingRates: TrainingRate[],
  residuals: OuterResidual[],
  minimumQuantileSamples = 20,
): ResidualProfile {
  if (!Number.isInteger(minimumQuantileSamples) || minimumQuantileSamples < 1)
    throw new Error("Residual profile minimum sample count must be a positive integer.");

  const { rateBySeriesOrigin, tiers } = velocityTierLookup(trainingRates);

  const grouped = new Map<string, Array<OuterResidual & { tier: VelocityTier }>>();
  let unmatchedResidualRows = 0;
  const seenResiduals = new Set<string>();
  for (const residual of residuals) {
    dateTimestamp(residual.originDate);
    if (!residual.store.trim() || !residual.sku.trim() || !Number.isInteger(residual.leadDay) || residual.leadDay < 1 ||
      !Number.isFinite(residual.actual) || residual.actual < 0 ||
      !Number.isFinite(residual.forecast) || residual.forecast < 0)
      throw new Error("Residual profile contains an invalid forecast residual.");
    const residualKey = key(residual.store, residual.sku, residual.originDate, String(residual.leadDay));
    if (seenResiduals.has(residualKey)) throw new Error("Residual profile contains duplicate forecast residuals.");
    seenResiduals.add(residualKey);
    const seriesOriginKey = key(residual.store, residual.sku, residual.originDate);
    const rate = rateBySeriesOrigin.get(seriesOriginKey);
    const tier = tiers.get(seriesOriginKey);
    if (!rate || !tier) {
      unmatchedResidualRows += 1;
      continue;
    }
    const groupKey = key(tier, String(residual.leadDay));
    const group = grouped.get(groupKey) ?? [];
    group.push({ ...residual, tier });
    grouped.set(groupKey, group);
  }

  const tierOrder: Record<VelocityTier, number> = { low: 0, medium: 1, high: 2 };
  const rows = [...grouped.values()].map((items): ResidualProfileRow => {
    const errors = items.map((item) => item.forecast - item.actual);
    const absoluteErrors = errors.map(Math.abs).sort((a, b) => a - b);
    const sampleCount = items.length;
    const enough = sampleCount >= minimumQuantileSamples;
    return {
      tier: items[0].tier,
      leadDay: items[0].leadDay,
      sampleCount,
      seriesCount: new Set(items.map((item) => key(item.store, item.sku))).size,
      originCount: new Set(items.map((item) => item.originDate)).size,
      meanBias: errors.reduce((sum, error) => sum + error, 0) / sampleCount,
      p50AbsoluteError: enough ? nearestRank(absoluteErrors, 0.5) : null,
      p80AbsoluteError: enough ? nearestRank(absoluteErrors, 0.8) : null,
      p90AbsoluteError: enough ? nearestRank(absoluteErrors, 0.9) : null,
      quantileStatus: enough ? "scored" : "too-few-samples",
    };
  }).sort((a, b) => tierOrder[a.tier] - tierOrder[b.tier] || a.leadDay - b.leadDay);

  return {
    matchedResidualRows: residuals.length - unmatchedResidualRows,
    unmatchedResidualRows,
    minimumQuantileSamples,
    rows,
  };
}

interface TieredResidual extends OuterResidual {
  tier: VelocityTier;
  targetTimestamp: number;
}

function fenwickAdd(tree: number[], index: number, value: number) {
  for (let cursor = index + 1; cursor < tree.length; cursor += cursor & -cursor)
    tree[cursor] += value;
}

function fenwickSelect(tree: number[], rank: number): number {
  let index = 0;
  let step = 1;
  while (step * 2 < tree.length) step *= 2;
  for (; step >= 1; step = Math.floor(step / 2)) {
    const next = index + step;
    if (next < tree.length && tree[next] < rank) {
      index = next;
      rank -= tree[next];
    }
  }
  return index;
}

/**
 * Evaluates a one-sided upper-demand envelope using only earlier outer-fold errors.
 * The pooled quantiles are empirical diagnostics, not conformal guarantees or order inputs.
 */
export function summarizePrequentialUpperBounds(
  trainingRates: TrainingRate[],
  residuals: OuterResidual[],
  minimumOrigins = MIN_PREQUENTIAL_ORIGINS,
  targetCapture = PREQUENTIAL_TARGET_CAPTURE,
): PrequentialUpperBoundRow[] {
  if (!Number.isInteger(minimumOrigins) || minimumOrigins < 1)
    throw new Error("Prequential upper-bound origin floors must be positive integers.");
  if (!Number.isFinite(targetCapture) || targetCapture <= 0 || targetCapture >= 1)
    throw new Error("Prequential upper-bound capture target must be in (0, 1).");

  const { tiers } = velocityTierLookup(trainingRates);
  const validModels = new Set<string>(forecastCandidates);
  const seen = new Set<string>();
  const grouped = new Map<string, { model: ForecastCandidate; seasonalPeriodDays: 7 | 365; tier: VelocityTier; leadDay: number; rows: TieredResidual[] }>();
  for (const residual of residuals) {
    const originTimestamp = dateTimestamp(residual.originDate);
    if (!residual.store.trim() || !residual.sku.trim() || !validModels.has(residual.model) || ![7, 365].includes(residual.seasonalPeriodDays) ||
      !Number.isInteger(residual.leadDay) || residual.leadDay < 1 ||
      !Number.isFinite(residual.actual) || residual.actual < 0 ||
      !Number.isFinite(residual.forecast) || residual.forecast < 0)
      throw new Error("Prequential upper-bound profile contains an invalid outer residual.");
    const residualKey = key(residual.store, residual.sku, residual.originDate, String(residual.leadDay));
    if (seen.has(residualKey)) throw new Error("Prequential upper-bound profile contains duplicate residuals.");
    seen.add(residualKey);
    const seriesOriginKey = key(residual.store, residual.sku, residual.originDate);
    const tier = tiers.get(seriesOriginKey);
    if (!tier) {
      continue;
    }
    const groupKey = key(residual.store, residual.model, String(residual.seasonalPeriodDays), tier, String(residual.leadDay));
    const group = grouped.get(groupKey) ?? {
      model: residual.model,
      seasonalPeriodDays: residual.seasonalPeriodDays,
      tier,
      leadDay: residual.leadDay,
      rows: [],
    };
    group.rows.push({
      ...residual,
      tier,
      targetTimestamp: originTimestamp + (residual.leadDay - 1) * DAY_MS,
    });
    grouped.set(groupKey, group);
  }

  const tierOrder: Record<VelocityTier, number> = { low: 0, medium: 1, high: 2 };
  const reports = [...grouped.values()].map((group): PrequentialUpperBoundRow => {
    const values = [...new Set(group.rows.map((row) => row.actual - row.forecast))]
      .sort((a, b) => a - b);
    const valueIndex = new Map(values.map((value, index) => [value, index]));
    const tree = Array.from({ length: values.length + 1 }, () => 0);
    const blocks = new Map<number, TieredResidual[]>();
    for (const row of group.rows) {
      const block = blocks.get(row.targetTimestamp) ?? [];
      block.push(row);
      blocks.set(row.targetTimestamp, block);
    }
    const orderedBlocks = [...blocks.entries()].sort(([a], [b]) => a - b);
    let calibrationRows = 0;
    let calibrationOrigins = 0;
    const calibrationOriginCounts: number[] = [];
    const calibrationRowCounts: number[] = [];
    const testOrigins = new Set<string>();
    const skuCaptures = new Map<string, { captures: number; rows: number; origins: Set<string> }>();
    let testRows = 0;
    let capturedRows = 0;
    let upperDemandTotal = 0;
    for (const [, block] of orderedBlocks) {
      // All rows for this target date are scored before any of them enter calibration.
      if (calibrationOrigins >= minimumOrigins && calibrationRows >= minimumOrigins) {
        const rank = Math.max(1, Math.ceil(targetCapture * calibrationRows));
        const upperResidual = values[fenwickSelect(tree, rank)];
        calibrationOriginCounts.push(calibrationOrigins);
        calibrationRowCounts.push(calibrationRows);
        for (const row of block) {
          const upperDemand = Math.max(0, row.forecast + upperResidual);
          const captured = row.actual <= upperDemand;
          testRows += 1;
          capturedRows += captured ? 1 : 0;
          upperDemandTotal += upperDemand;
          testOrigins.add(row.originDate);
          const sku = key(row.store, row.sku);
          const support = skuCaptures.get(sku) ?? { captures: 0, rows: 0, origins: new Set<string>() };
          support.captures += captured ? 1 : 0;
          support.rows += 1;
          support.origins.add(row.originDate);
          skuCaptures.set(sku, support);
        }
      }
      for (const row of block) {
        fenwickAdd(tree, valueIndex.get(row.actual - row.forecast)!, 1);
        calibrationRows += 1;
      }
      calibrationOrigins += 1;
    }

    const status: PrequentialUpperBoundRow["status"] =
      calibrationOriginCounts.length === 0
        ? "too-few-calibration-origins"
        : testOrigins.size < minimumOrigins
          ? "too-few-test-origins"
          : "scored";
    const supportedSkuRates = [...skuCaptures.values()]
      .filter((support) => support.origins.size >= MIN_PER_SKU_CAPTURE_ORIGINS)
      .map((support) => support.captures / support.rows)
      .sort((a, b) => a - b);
    const scored = status === "scored";
    const quantile = (probability: number) =>
      supportedSkuRates.length >= 3 ? nearestRank(supportedSkuRates, probability) : null;
    return {
      model: group.model,
      seasonalPeriodDays: group.seasonalPeriodDays,
      tier: group.tier,
      leadDay: group.leadDay,
      targetCapture,
      calibrationOriginsMin: calibrationOriginCounts.length
        ? Math.min(...calibrationOriginCounts)
        : 0,
      calibrationOriginsMean: calibrationOriginCounts.length
        ? calibrationOriginCounts.reduce((sum, count) => sum + count, 0) / calibrationOriginCounts.length
        : null,
      calibrationRowsMean: calibrationRowCounts.length
        ? calibrationRowCounts.reduce((sum, count) => sum + count, 0) / calibrationRowCounts.length
        : null,
      candidateTestOrigins: orderedBlocks.length,
      scoredTestOrigins: testOrigins.size,
      testRows,
      observedCapture: scored ? capturedRows / testRows : null,
      meanUpperDemand: scored ? upperDemandTotal / testRows : null,
      perSkuCount: supportedSkuRates.length,
      perSkuCaptureP10: scored ? quantile(0.1) : null,
      perSkuCaptureP50: scored ? quantile(0.5) : null,
      perSkuCaptureP90: scored ? quantile(0.9) : null,
      status,
    };
  });
  return reports.sort((a, b) => tierOrder[a.tier] - tierOrder[b.tier] || a.leadDay - b.leadDay || a.model.localeCompare(b.model));
}

interface HorizonResidualWindow {
  store: string;
  sku: string;
  originDate: string;
  model: ForecastCandidate;
  seasonalPeriodDays: 7 | 365;
  tier: VelocityTier;
  originTimestamp: number;
  endTimestamp: number;
  actualTotal: number;
  forecastTotal: number;
  error: number;
}

/**
 * Replays empirical upper-demand capture over complete, non-overlapping forecast horizons.
 * Each horizon's candidate margin uses only earlier completed horizons of the same store,
 * selected model and origin-local velocity tier. This remains a diagnostic, not an order input.
 */
export function summarizePrequentialHorizonUpperBounds(
  trainingRates: TrainingRate[],
  residuals: OuterResidual[],
  horizonDays: number,
  minimumOrigins = MIN_PREQUENTIAL_ORIGINS,
  targetCapture = PREQUENTIAL_TARGET_CAPTURE,
): PrequentialHorizonBoundRow[] {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90)
    throw new Error("Prequential horizon bounds require an integer horizon from 1 to 90 days.");
  if (!Number.isInteger(minimumOrigins) || minimumOrigins < 1)
    throw new Error("Prequential horizon origin floors must be positive integers.");
  if (!Number.isFinite(targetCapture) || targetCapture <= 0 || targetCapture >= 1)
    throw new Error("Prequential horizon target capture must be in (0, 1).");

  const { tiers } = velocityTierLookup(trainingRates);
  const validModels = new Set<string>(forecastCandidates);
  const seenResiduals = new Set<string>();
  const bySeriesOrigin = new Map<string, OuterResidual[]>();
  for (const residual of residuals) {
    dateTimestamp(residual.originDate);
    if (!residual.store.trim() || !residual.sku.trim() || !validModels.has(residual.model) || ![7, 365].includes(residual.seasonalPeriodDays) ||
      !Number.isInteger(residual.leadDay) || residual.leadDay < 1 || residual.leadDay > horizonDays ||
      !Number.isFinite(residual.actual) || residual.actual < 0 ||
      !Number.isFinite(residual.forecast) || residual.forecast < 0)
      throw new Error("Prequential horizon profile contains an invalid outer residual.");
    const residualKey = key(residual.store, residual.sku, residual.originDate, String(residual.leadDay));
    if (seenResiduals.has(residualKey)) throw new Error("Prequential horizon profile contains duplicate residuals.");
    seenResiduals.add(residualKey);
    const seriesOriginKey = key(residual.store, residual.sku, residual.originDate);
    const rows = bySeriesOrigin.get(seriesOriginKey) ?? [];
    rows.push(residual);
    bySeriesOrigin.set(seriesOriginKey, rows);
  }

  const windowsByGroup = new Map<string, { model: ForecastCandidate; seasonalPeriodDays: 7 | 365; tier: VelocityTier; rows: HorizonResidualWindow[]; incompleteWindows: number }>();
  for (const rows of bySeriesOrigin.values()) {
    rows.sort((a, b) => a.leadDay - b.leadDay);
    const first = rows[0];
    if (rows.some((row) => row.store !== first.store || row.sku !== first.sku ||
      row.originDate !== first.originDate || row.model !== first.model || row.seasonalPeriodDays !== first.seasonalPeriodDays))
      throw new Error("Prequential horizon profile rows must share a series, origin and selected model.");
    if (rows.length !== horizonDays || rows.some((row, index) => row.leadDay !== index + 1)) {
      const tier = tiers.get(key(first.store, first.sku, first.originDate));
      if (!tier) continue;
      const groupKey = key(first.store, first.model, String(first.seasonalPeriodDays), tier);
      const group = windowsByGroup.get(groupKey) ?? {
        model: first.model,
        seasonalPeriodDays: first.seasonalPeriodDays,
        tier,
        rows: [],
        incompleteWindows: 0,
      };
      group.incompleteWindows += 1;
      windowsByGroup.set(groupKey, group);
      continue;
    }
    const tier = tiers.get(key(first.store, first.sku, first.originDate));
    if (!tier) continue;
    const originTimestamp = dateTimestamp(first.originDate);
    const actualTotal = rows.reduce((sum, row) => sum + row.actual, 0);
    const forecastTotal = rows.reduce((sum, row) => sum + row.forecast, 0);
    const groupKey = key(first.store, first.model, String(first.seasonalPeriodDays), tier);
    const group = windowsByGroup.get(groupKey) ?? {
      model: first.model,
      seasonalPeriodDays: first.seasonalPeriodDays,
      tier,
      rows: [],
      incompleteWindows: 0,
    };
    group.rows.push({
      store: first.store,
      sku: first.sku,
      originDate: first.originDate,
      model: first.model,
      seasonalPeriodDays: first.seasonalPeriodDays,
      tier,
      originTimestamp,
      endTimestamp: originTimestamp + horizonDays * DAY_MS - 1,
      actualTotal,
      forecastTotal,
      error: actualTotal - forecastTotal,
    });
    windowsByGroup.set(groupKey, group);
  }

  const tierOrder: Record<VelocityTier, number> = { low: 0, medium: 1, high: 2 };
  const reports = [...windowsByGroup.values()].map((group): PrequentialHorizonBoundRow => {
    const values = [...new Set(group.rows.map((row) => row.error))].sort((a, b) => a - b);
    const valueIndex = new Map(values.map((value, index) => [value, index]));
    const tree = Array.from({ length: values.length + 1 }, () => 0);
    const blocks = new Map<number, HorizonResidualWindow[]>();
    for (const row of group.rows) {
      const block = blocks.get(row.originTimestamp) ?? [];
      block.push(row);
      blocks.set(row.originTimestamp, block);
    }
    const orderedBlocks = [...blocks.entries()].sort(([a], [b]) => a - b);
    for (let index = 1; index < orderedBlocks.length; index += 1) {
      if (orderedBlocks[index][0] - orderedBlocks[index - 1][0] < horizonDays * DAY_MS)
        throw new Error("Prequential horizon profile requires non-overlapping outer forecast windows.");
    }
    let calibrationRows = 0;
    let calibrationOrigins = 0;
    let eligibleBlockIndex = 0;
    const calibrationOriginCounts: number[] = [];
    const scoredOrigins = new Set<string>();
    const skuCaptures = new Map<string, { captures: number; windows: number; origins: Set<string> }>();
    let testWindows = 0;
    let capturedWindows = 0;
    let upperDemandTotal = 0;
    for (let blockIndex = 0; blockIndex < orderedBlocks.length; blockIndex += 1) {
      const [originTimestamp, block] = orderedBlocks[blockIndex];
      while (eligibleBlockIndex < blockIndex) {
        const [, earlierBlock] = orderedBlocks[eligibleBlockIndex];
        if (earlierBlock[0].endTimestamp >= originTimestamp) break;
        for (const row of earlierBlock) {
          fenwickAdd(tree, valueIndex.get(row.error)!, 1);
          calibrationRows += 1;
        }
        calibrationOrigins += 1;
        eligibleBlockIndex += 1;
      }
      // A historical horizon must finish before this forecast window begins.
      // Score every SKU for this origin before adding any same-origin window.
      if (calibrationOrigins >= minimumOrigins && calibrationRows >= minimumOrigins) {
        const rank = Math.max(1, Math.ceil(targetCapture * calibrationRows));
        const upperResidual = values[fenwickSelect(tree, rank)];
        calibrationOriginCounts.push(calibrationOrigins);
        for (const row of block) {
          const upperDemand = Math.max(0, row.forecastTotal + upperResidual);
          const captured = row.actualTotal <= upperDemand;
          testWindows += 1;
          capturedWindows += captured ? 1 : 0;
          upperDemandTotal += upperDemand;
          scoredOrigins.add(row.originDate);
          const sku = key(row.store, row.sku);
          const support = skuCaptures.get(sku) ?? { captures: 0, windows: 0, origins: new Set<string>() };
          support.captures += captured ? 1 : 0;
          support.windows += 1;
          support.origins.add(row.originDate);
          skuCaptures.set(sku, support);
        }
      }
    }

    const status: PrequentialHorizonBoundRow["status"] =
      calibrationOriginCounts.length === 0
        ? "too-few-calibration-origins"
        : scoredOrigins.size < minimumOrigins
          ? "too-few-test-origins"
          : "scored";
    const supportedSkuRates = [...skuCaptures.values()]
      .filter((support) => support.origins.size >= MIN_PER_SKU_CAPTURE_ORIGINS)
      .map((support) => support.captures / support.windows)
      .sort((a, b) => a - b);
    const scored = status === "scored";
    const quantile = (probability: number) =>
      supportedSkuRates.length >= 3 ? nearestRank(supportedSkuRates, probability) : null;
    return {
      model: group.model,
      seasonalPeriodDays: group.seasonalPeriodDays,
      tier: group.tier,
      horizonDays,
      targetCapture,
      incompleteWindows: group.incompleteWindows,
      calibrationOriginsMin: calibrationOriginCounts.length ? Math.min(...calibrationOriginCounts) : 0,
      calibrationOriginsMean: calibrationOriginCounts.length
        ? calibrationOriginCounts.reduce((sum, count) => sum + count, 0) / calibrationOriginCounts.length
        : null,
      candidateTestOrigins: orderedBlocks.length,
      scoredTestOrigins: scoredOrigins.size,
      testWindows,
      observedCapture: scored ? capturedWindows / testWindows : null,
      meanUpperDemand: scored ? upperDemandTotal / testWindows : null,
      perSkuCount: supportedSkuRates.length,
      perSkuCaptureP10: scored ? quantile(0.1) : null,
      perSkuCaptureP50: scored ? quantile(0.5) : null,
      perSkuCaptureP90: scored ? quantile(0.9) : null,
      status,
    };
  });
  return reports.sort((a, b) => tierOrder[a.tier] - tierOrder[b.tier] || a.model.localeCompare(b.model));
}
