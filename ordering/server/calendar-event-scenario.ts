const MIN_CALIBRATION_ROWS = 30;
const MIN_CALIBRATION_ORIGINS = 3;
const MIN_EVENT_DATES = 3;
const MIN_HOLDOUT_ROWS = 30;
const MIN_HOLDOUT_ORIGINS = 3;
const MIN_HOLDOUT_DATES = 3;
const PRIOR_ROWS = 20;
const MAX_LOG_ADJUSTMENT = Math.log(2);

export interface CalendarEventResidual {
  store: string;
  sku: string;
  originDate: string;
  targetDate: string;
  eventType: string;
  seasonalPeriodDays: 7 | 365;
  forecast: number;
  actual: number;
}

export interface CalendarEventEffect {
  store: string;
  eventType: string;
  seasonalPeriodDays: 7 | 365;
  status: "ready" | "withheld";
  multiplier: number | null;
  calibrationRows: number;
  calibrationOrigins: number;
  calibrationEventDates: number;
  holdoutRows: number;
  holdoutOrigins: number;
  holdoutEventDates: number;
  baselineWape: number | null;
  scenarioWape: number | null;
  scenarioBiasPercent: number | null;
  reason: string | null;
}

export interface CalendarEventScenarioProfile {
  status: "ready" | "withheld";
  effects: CalendarEventEffect[];
  reason: string | null;
}

interface GroupStats {
  baseAbsoluteError: number;
  scenarioAbsoluteError: number;
  actualUnits: number;
  biasUnits: number;
  rows: number;
  origins: Set<string>;
  eventDates: Set<string>;
}

function timestamp(date: string): number {
  const value = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== date)
    throw new Error("Calendar event residual contains an invalid date.");
  return value;
}

function groupKey(store: string, eventType: string, seasonalPeriodDays: 7 | 365): string {
  return JSON.stringify([store, eventType, seasonalPeriodDays]);
}

function nearestRankMedian(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function validateResiduals(samples: CalendarEventResidual[]): CalendarEventResidual[] {
  if (samples.length > 250_000)
    throw new Error("Calendar event residuals exceed 250,000 rows.");
  const seen = new Set<string>();
  for (const sample of samples) {
    const origin = timestamp(sample.originDate);
    const target = timestamp(sample.targetDate);
    if (target < origin || !sample.store.trim() || !sample.sku.trim() ||
      !sample.eventType.trim() || sample.eventType.length > 80 ||
      ![7, 365].includes(sample.seasonalPeriodDays) ||
      !Number.isFinite(sample.forecast) || sample.forecast < 0 ||
      !Number.isFinite(sample.actual) || sample.actual < 0)
      throw new Error("Calendar event residual is invalid or precedes its forecast origin.");
    const rowKey = JSON.stringify([
      sample.store, sample.sku, sample.originDate, sample.targetDate, sample.eventType, sample.seasonalPeriodDays,
    ]);
    if (seen.has(rowKey)) throw new Error("Duplicate calendar event residual.");
    seen.add(rowKey);
  }
  return [...samples].sort((left, right) =>
    left.originDate.localeCompare(right.originDate) ||
    left.targetDate.localeCompare(right.targetDate) ||
    left.store.localeCompare(right.store) ||
    left.eventType.localeCompare(right.eventType) ||
    left.sku.localeCompare(right.sku),
  );
}

function estimateMultiplier(samples: CalendarEventResidual[]): number | null {
  const origins = new Set(samples.map((sample) => sample.originDate));
  const eventDates = new Set(samples.map((sample) => sample.targetDate));
  if (samples.length < MIN_CALIBRATION_ROWS ||
    origins.size < MIN_CALIBRATION_ORIGINS ||
    eventDates.size < MIN_EVENT_DATES)
    return null;
  const logResiduals = samples.map((sample) => Math.max(
    -MAX_LOG_ADJUSTMENT,
    Math.min(MAX_LOG_ADJUSTMENT,
      Math.log1p(sample.actual) - Math.log1p(sample.forecast)),
  ));
  const shrinkage = samples.length / (samples.length + PRIOR_ROWS);
  const multiplier = Math.exp(nearestRankMedian(logResiduals) * shrinkage);
  return Math.max(0.5, Math.min(2, multiplier));
}

function createGroupStats(): GroupStats {
  return {
    baseAbsoluteError: 0,
    scenarioAbsoluteError: 0,
    actualUnits: 0,
    biasUnits: 0,
    rows: 0,
    origins: new Set(),
    eventDates: new Set(),
  };
}

/**
 * Builds event-type effects from strictly earlier, out-of-fold SKU forecasts.
 * All samples sharing an origin are scored before any of them can calibrate a
 * peer sample from that same origin. Effects are pooled by store and exact
 * event type and selected seasonal cycle, robustly estimated in log1p space, shrunk toward neutral and
 * capped. A holdout gate is required before a current-origin effect is ready.
 */
export function buildCalendarEventScenarioProfile(
  input: CalendarEventResidual[],
  currentOriginDate: string,
): CalendarEventScenarioProfile {
  timestamp(currentOriginDate);
  const samples = validateResiduals(input);
  if (!samples.length) return {
    status: "withheld",
    effects: [],
    reason: "No clean event-day forecast residuals are available for calibration.",
  };
  if (samples.some((sample) => sample.originDate >= currentOriginDate))
    throw new Error("Calendar event calibration includes a current or future forecast origin.");

  const calibration = new Map<string, CalendarEventResidual[]>();
  const holdouts = new Map<string, GroupStats>();
  for (let offset = 0; offset < samples.length;) {
    let end = offset + 1;
    while (end < samples.length && samples[end].originDate === samples[offset].originDate)
      end += 1;
    const originBatch = samples.slice(offset, end);
    for (const sample of originBatch) {
      const key = groupKey(sample.store, sample.eventType, sample.seasonalPeriodDays);
      const prior = calibration.get(key) ?? [];
      const multiplier = estimateMultiplier(prior);
      if (multiplier === null) continue;
      const adjustedForecast = Math.max(0, (sample.forecast + 1) * multiplier - 1);
      const stats = holdouts.get(key) ?? createGroupStats();
      stats.baseAbsoluteError += Math.abs(sample.forecast - sample.actual);
      stats.scenarioAbsoluteError += Math.abs(adjustedForecast - sample.actual);
      stats.actualUnits += sample.actual;
      stats.biasUnits += adjustedForecast - sample.actual;
      stats.rows += 1;
      stats.origins.add(sample.originDate);
      stats.eventDates.add(sample.targetDate);
      holdouts.set(key, stats);
    }
    // Batch insertion prevents same-origin peer outcomes from leaking into
    // another SKU's event effect at the same rolling forecast origin.
    for (const sample of originBatch) {
      const key = groupKey(sample.store, sample.eventType, sample.seasonalPeriodDays);
      const prior = calibration.get(key) ?? [];
      prior.push(sample);
      calibration.set(key, prior);
    }
    offset = end;
  }

  const keys = [...new Set([...calibration.keys(), ...holdouts.keys()])].sort();
  const effects = keys.map((key): CalendarEventEffect => {
    const [store, eventType, seasonalPeriodDays] = JSON.parse(key) as [string, string, 7 | 365];
    const prior = calibration.get(key) ?? [];
    const multiplier = estimateMultiplier(prior);
    const stats = holdouts.get(key) ?? createGroupStats();
    const baselineWape = stats.actualUnits > 0
      ? stats.baseAbsoluteError / stats.actualUnits
      : null;
    const scenarioWape = stats.actualUnits > 0
      ? stats.scenarioAbsoluteError / stats.actualUnits
      : null;
    const scenarioBiasPercent = stats.actualUnits > 0
      ? stats.biasUnits / stats.actualUnits
      : null;
    let reason: string | null = null;
    if (multiplier === null)
      reason = "Insufficient earlier event support for a current forecast.";
    else if (stats.rows < MIN_HOLDOUT_ROWS ||
      stats.origins.size < MIN_HOLDOUT_ORIGINS ||
      stats.eventDates.size < MIN_HOLDOUT_DATES)
      reason = "Insufficient untouched event-day holdout support.";
    else if (baselineWape === null || scenarioWape === null || scenarioBiasPercent === null)
      reason = "Event holdout metrics are unavailable because actual demand is zero.";
    else if (scenarioWape >= baselineWape)
      reason = "The event scenario did not improve event-day holdout WAPE.";
    else if (Math.abs(scenarioBiasPercent) > 0.25 * baselineWape)
      reason = "The event scenario failed the 25% baseline event-day WAPE bias guard.";
    return {
      store,
      eventType,
      seasonalPeriodDays,
      status: reason ? "withheld" : "ready",
      multiplier: reason ? null : multiplier,
      calibrationRows: prior.length,
      calibrationOrigins: new Set(prior.map((sample) => sample.originDate)).size,
      calibrationEventDates: new Set(prior.map((sample) => sample.targetDate)).size,
      holdoutRows: stats.rows,
      holdoutOrigins: stats.origins.size,
      holdoutEventDates: stats.eventDates.size,
      baselineWape,
      scenarioWape,
      scenarioBiasPercent,
      reason,
    };
  });
  return {
    status: effects.some((effect) => effect.status === "ready") ? "ready" : "withheld",
    effects,
    reason: effects.some((effect) => effect.status === "ready")
      ? null
      : "No event type passed the earlier-support and untouched holdout gates.",
  };
}
