import type {
  DemandObservation,
  GlobalCategoryDiagnostic,
  EventCalendarRow,
  AssortmentSnapshotRow,
  GlobalDemandPattern,
  GlobalDemandPatternDiagnostic,
  GlobalSeriesDiagnostic,
} from "../src/domain.js";
import { forecastDailyValues } from "./rules.js";

const DAY_MS = 86_400_000;
const FEATURE_HISTORY_DAYS = 56;
const TRAIN_ORIGIN_STRIDE_DAYS = 28;
const MINIMUM_TRAINING_ORIGINS = 3;
const DEFAULT_MINIMUM_OUTER_ORIGINS = 8;
const MAX_OUTER_ORIGINS = 12;
const MAX_TRAINING_ROWS = 100_000;
const MAX_PREDICTION_ROWS = 10_000;
const MINIMUM_COLD_START_TRAINING_ROWS = 100;
const MAX_PANEL_CALENDAR_CELLS = 3_000_000;
const MAX_EXPERIMENT_WORKER_CELLS = 3_000_000;
const MIN_PATTERN_EVENTS = 8;
const ADI_PATTERN_CUTOFF = 1.32;
const CV2_PATTERN_CUTOFF = 0.49;
const demandPatternOrder: GlobalDemandPattern[] = [
  "smooth", "erratic", "intermittent", "lumpy", "zero-demand", "unclassified",
];

const featureNames = [
  "store_id",
  "category_id",
  "horizon_day",
  "lag_1",
  "lag_7",
  "lag_14",
  "lag_28",
  "lag_56",
  "mean_7",
  "mean_28",
  "mean_56",
  "nonzero_28",
  "dow_sin",
  "dow_cos",
  "year_sin",
  "year_cos",
] as const;
const calendarFeatureNames = [
  "event_on_target_date",
  "event_on_next_date",
  "event_on_previous_date",
  "calendar_unknown",
] as const;
const MAX_CALENDAR_EVENT_TYPES = 32;
const OTHER_CALENDAR_EVENT_TYPE = "other";

interface Point {
  date: string;
  demand: number | null;
  observed: boolean;
}

interface PanelSeries {
  key: string;
  store: string;
  sku: string;
  category: string;
  dates: string[];
  /** NaN represents a missing or withheld demand value. */
  demand: Float64Array;
  /** Nonzero when a source row existed, even if its demand was withheld. */
  observed: Uint8Array;
}

function demandAt(series: PanelSeries, index: number): number | null | undefined {
  if (index < 0 || index >= series.dates.length) return undefined;
  const value = series.demand[index];
  return Number.isNaN(value) ? null : value;
}

function pointAt(series: PanelSeries, index: number): Point | undefined {
  if (index < 0 || index >= series.dates.length) return undefined;
  const value = series.demand[index];
  return {
    date: series.dates[index],
    demand: Number.isNaN(value) ? null : value,
    observed: series.observed[index] !== 0,
  };
}

function cleanDemandWindow(
  series: PanelSeries,
  start: number,
  endExclusive: number,
): number[] | null {
  if (start < 0 || endExclusive > series.dates.length || endExclusive <= start)
    return null;
  const values: number[] = [];
  for (let index = start; index < endExclusive; index++) {
    const value = demandAt(series, index);
    if (value === null || value === undefined) return null;
    values.push(value);
  }
  return values;
}

function isCleanRange(
  series: PanelSeries,
  start: number,
  endExclusive: number,
): boolean {
  if (start < 0 || endExclusive > series.dates.length || endExclusive <= start)
    return false;
  for (let index = start; index < endExclusive; index++)
    if (Number.isNaN(series.demand[index])) return false;
  return true;
}

function hasObservedBefore(series: PanelSeries, endExclusive: number): boolean {
  const end = Math.min(endExclusive, series.observed.length);
  for (let index = 0; index < end; index++)
    if (series.observed[index] !== 0) return true;
  return false;
}

/** Re-openable source for one store/SKU observation series at a time. */
export type HistorySeriesSource = () => Iterable<DemandObservation[]>;
type HistoryInput = DemandObservation[] | HistorySeriesSource;

function createPanelSeries(
  key: string,
  store: string,
  sku: string,
  category: string,
  dates: string[],
  dateIndexes: Map<string, number>,
  rows: DemandObservation[],
): PanelSeries {
  const demand = new Float64Array(dates.length).fill(Number.NaN);
  const observed = new Uint8Array(dates.length);
  for (const row of rows) {
    const index = dateIndexes.get(row.date);
    if (index === undefined)
      throw new Error("History source changed between panel forecast scans.");
    observed[index] = 1;
    if (row.stockout === false && row.promotion === false)
      demand[index] = row.unitsSold;
  }
  return { key, store, sku, category, dates, demand, observed };
}

interface CalendarInterval {
  start: string;
  end: string;
  events: Map<string, Set<string>>;
}
interface CalendarSnapshot {
  availableFrom: string;
  intervals: CalendarInterval[];
}
type CalendarIndex = Map<string, CalendarSnapshot[]>;

export interface CalendarEventLookupResult {
  status: "known" | "unknown";
  eventTypes: string[];
}
export type CalendarEventLookup = (
  store: string,
  targetDate: string,
  originDate: string,
) => CalendarEventLookupResult;

export interface GlobalForecastRequest {
  originDate: string;
  featureNames: readonly string[];
  training_features: number[][];
  targets: number[];
  trainingOriginDates: string[];
  trainingTargetDates: string[];
  trainingSkus: string[];
  trainingStores: string[];
  prediction_features: number[][];
  predictionTargetDates: string[];
  predictionSkus: string[];
  identityExcludedSeries: number;
  unseenSkuHoldoutSkus: string[];
  coldStartHoldoutSkus: string[];
  coldStartRequest: GlobalForecastRequest | null;
  coldStartCatalogRequest: GlobalForecastRequest | null;
  coldStartCatalogSupportRows: number;
  coldStartCatalogCategoryRows: number;
  coldStartCatalogBrandRows: number;
  categorical_feature_indices: number[];
  observations: Array<{
    key: string;
    store: string;
    sku: string;
    category: string;
    date: string;
    actual: number;
    runRate28: number;
    seasonalNaive7: number;
    demandPattern: GlobalDemandPattern;
  }>;
}

export interface GlobalForecastBuildResult {
  status: "ready" | "insufficient-clean-history" | "insufficient-origins" | "limits-exceeded";
  horizonDays: number;
  minimumOuterOrigins: number;
  totalSeries: number;
  requests: GlobalForecastRequest[];
}

export interface GlobalForecastMetrics {
  rows: number;
  mae: number | null;
  wape: number | null;
  biasPercent: number | null;
}

export interface GlobalForecastBacktestResult {
  status: "diagnostic-only" | "insufficient-clean-history" | "insufficient-origins" | "limits-exceeded";
  horizonDays: number;
  minimumOuterOrigins: number;
  totalSeries: number;
  calendarIncluded: boolean;
  calendarCoverage: { scoredRows: number; knownRows: number; unknownRows: number } | null;
  origins: Array<{
    originDate: string;
    actualSeries: number;
    identityExcludedSeries: number;
    unseenSkuCount: number;
    unseenSkuIdentity: GlobalForecastMetrics;
    unseenSkuRunRate28: GlobalForecastMetrics;
    unseenSkuSeasonalNaive7: GlobalForecastMetrics;
    coldStartSkuCount: number;
    coldStartOrigins: number;
    coldStartModel: GlobalForecastMetrics;
    coldStartPeerRate: GlobalForecastMetrics;
    coldStartZero: GlobalForecastMetrics;
    coldStartCatalogModel: GlobalForecastMetrics | null;
    coldStartCatalogSupportRows: number;
    coldStartCatalogCategoryRows: number;
    coldStartCatalogBrandRows: number;
    model: GlobalForecastMetrics;
    skuIdentityModel: GlobalForecastMetrics;
    runRate28: GlobalForecastMetrics;
    seasonalNaive7: GlobalForecastMetrics;
    calendarModel: GlobalForecastMetrics | null;
    calendarCoverage: { scoredRows: number; knownRows: number; unknownRows: number } | null;
  }>;
  seriesResults: GlobalSeriesDiagnostic[];
  categoryResults: GlobalCategoryDiagnostic[];
  patternResults: GlobalDemandPatternDiagnostic[];
  aggregate: {
    unseenSkuCount: number;
    model: GlobalForecastMetrics;
    skuIdentityModel: GlobalForecastMetrics;
    runRate28: GlobalForecastMetrics;
    seasonalNaive7: GlobalForecastMetrics;
    calendarModel: GlobalForecastMetrics | null;
    unseenSkuIdentity: GlobalForecastMetrics | null;
    unseenSkuRunRate28: GlobalForecastMetrics | null;
    unseenSkuSeasonalNaive7: GlobalForecastMetrics | null;
    coldStartSkuCount: number;
    coldStartOrigins: number;
    coldStartModel: GlobalForecastMetrics | null;
    coldStartPeerRate: GlobalForecastMetrics | null;
    coldStartZero: GlobalForecastMetrics | null;
    coldStartCatalogModel: GlobalForecastMetrics | null;
    coldStartCatalogSupportRows: number;
    coldStartCatalogCategoryRows: number;
    coldStartCatalogBrandRows: number;
    calendarCoverage: { scoredRows: number; knownRows: number; unknownRows: number } | null;
  } | null;
}

function classifyDemandPattern(values: number[]): GlobalDemandPattern {
  const positive = values.filter((value) => value > 0);
  if (!positive.length) return "zero-demand";
  if (positive.length < MIN_PATTERN_EVENTS) return "unclassified";
  const adi = values.length / positive.length;
  const mean = positive.reduce((sum, value) => sum + value, 0) / positive.length;
  const sampleVariance = positive.reduce(
    (sum, value) => sum + (value - mean) ** 2,
    0,
  ) / (positive.length - 1);
  const cv2 = sampleVariance / mean ** 2;
  const infrequent = adi >= ADI_PATTERN_CUTOFF;
  const variable = cv2 >= CV2_PATTERN_CUTOFF;
  return infrequent
    ? variable ? "lumpy" : "intermittent"
    : variable ? "erratic" : "smooth";
}

function dateTimestamp(value: string): number {
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value)
    throw new Error(`Invalid history date: ${value}`);
  return timestamp;
}

function createCalendarIndex(rows: EventCalendarRow[] = []): CalendarIndex {
  if (rows.length > 100_000) throw new Error("Event calendar exceeds 100,000 rows.");
  const stores = new Map<string, Map<string, Map<string, CalendarInterval>>>();
  const seenEvents = new Set<string>();
  for (const row of rows) {
    dateTimestamp(row.availableFrom);
    dateTimestamp(row.coveredStart);
    dateTimestamp(row.coveredEnd);
    if (!row.coverageComplete || row.coveredEnd < row.coveredStart || !row.store.trim() || row.store.length > 80)
      throw new Error("Invalid event calendar store or coverage interval.");
    if (Boolean(row.eventDate) !== Boolean(row.eventType))
      throw new Error("Event calendar rows must provide both event date and type, or neither.");
    const storeSnapshots = stores.get(row.store) ?? new Map();
    const snapshotIntervals = storeSnapshots.get(row.availableFrom) ?? new Map();
    const intervalKey = JSON.stringify([row.coveredStart, row.coveredEnd]);
    const interval = snapshotIntervals.get(intervalKey) ?? {
      start: row.coveredStart,
      end: row.coveredEnd,
      events: new Map<string, Set<string>>(),
    };
    if (row.eventDate) {
      dateTimestamp(row.eventDate);
      if (row.eventDate < row.coveredStart || row.eventDate > row.coveredEnd ||
        !row.eventType?.trim() || row.eventType.length > 80)
        throw new Error("Event date or type is outside its declared calendar coverage.");
      const eventKey = JSON.stringify([row.store, row.availableFrom, row.eventDate, row.eventType]);
      if (seenEvents.has(eventKey)) throw new Error("Duplicate event in a calendar snapshot.");
      seenEvents.add(eventKey);
      const types = interval.events.get(row.eventDate) ?? new Set<string>();
      types.add(row.eventType);
      interval.events.set(row.eventDate, types);
    }
    snapshotIntervals.set(intervalKey, interval);
    storeSnapshots.set(row.availableFrom, snapshotIntervals);
    stores.set(row.store, storeSnapshots);
  }
  const result: CalendarIndex = new Map();
  for (const [store, snapshots] of stores) {
    result.set(store, [...snapshots.entries()].map(([availableFrom, intervals]) => {
      const ordered = [...intervals.values()].sort((a, b) => a.start.localeCompare(b.start));
      if (ordered.some((interval, index) => index > 0 && ordered[index - 1].end >= interval.start))
        throw new Error("Calendar coverage intervals overlap within a store snapshot.");
      return { availableFrom, intervals: ordered };
    }).sort((a, b) => a.availableFrom.localeCompare(b.availableFrom)));
  }
  return result;
}

interface CalendarEventVocabulary {
  types: string[];
  includesOther: boolean;
}

function calendarEventTypes(calendar: CalendarIndex): CalendarEventVocabulary {
  const types = new Set<string>();
  for (const snapshots of calendar.values())
    for (const snapshot of snapshots)
      for (const interval of snapshot.intervals)
        for (const eventTypes of interval.events.values())
          for (const eventType of eventTypes) types.add(eventType);
  // Avoid allowing arbitrary imported labels to expand pooled worker matrices
  // without bound. Keep a catch-all feature for types beyond the cap.
  const ordered = [...types].sort();
  return {
    types: ordered.slice(0, MAX_CALENDAR_EVENT_TYPES),
    includesOther: ordered.length > MAX_CALENDAR_EVENT_TYPES,
  };
}

function eventTypesForDate(
  calendar: CalendarIndex,
  store: string,
  targetDate: string,
  originDate: string,
): CalendarEventLookupResult {
  const snapshots = calendar.get(store);
  if (!snapshots) return { status: "unknown", eventTypes: [] };
  const snapshot = [...snapshots].reverse().find((item) =>
    item.availableFrom <= originDate && item.intervals.some(
      (interval) => interval.start <= targetDate && targetDate <= interval.end,
    ),
  );
  const interval = snapshot?.intervals.find(
    (item) => item.start <= targetDate && targetDate <= item.end,
  );
  if (!interval) return { status: "unknown", eventTypes: [] };
  return {
    status: "known",
    eventTypes: [...(interval.events.get(targetDate) ?? [])].sort(),
  };
}

/** Builds one indexed point-in-time lookup for the store-level order backtest. */
export function createCalendarEventLookup(rows: EventCalendarRow[]): CalendarEventLookup {
  const calendar = createCalendarIndex(rows);
  const cache = new Map<string, CalendarEventLookupResult>();
  return (store, targetDate, originDate) => {
    dateTimestamp(targetDate);
    dateTimestamp(originDate);
    const key = JSON.stringify([store, targetDate, originDate]);
    const cached = cache.get(key);
    if (cached) return cached;
    const result = eventTypesForDate(calendar, store, targetDate, originDate);
    if (cache.size >= 100_000) cache.clear();
    cache.set(key, result);
    return result;
  };
}

function calendarTypeFeatureNames(vocabulary: CalendarEventVocabulary): string[] {
  return [
    ...vocabulary.types.flatMap((_, index) => [
    `calendar_type_${index}_on_target_date`,
    `calendar_type_${index}_on_next_date`,
    `calendar_type_${index}_on_previous_date`,
    ]),
    ...(vocabulary.includesOther ? [
      `calendar_type_${OTHER_CALENDAR_EVENT_TYPE}_on_target_date`,
      `calendar_type_${OTHER_CALENDAR_EVENT_TYPE}_on_next_date`,
      `calendar_type_${OTHER_CALENDAR_EVENT_TYPE}_on_previous_date`,
    ] : []),
  ];
}

function calendarFeatures(
  calendar: CalendarIndex,
  store: string,
  targetDate: string,
  originDate: string,
  vocabulary: CalendarEventVocabulary = calendarEventTypes(calendar),
): number[] {
  const typedFeatureCount = vocabulary.types.length + Number(vocabulary.includesOther);
  const target = dateTimestamp(targetDate);
  const dates = [-1, 0, 1].map((offset) =>
    new Date(target + offset * DAY_MS).toISOString().slice(0, 10),
  );
  const eventLookup = dates.map((date) =>
    eventTypesForDate(calendar, store, date, originDate),
  );
  if (eventLookup.some((result) => result.status === "unknown"))
    return [0, 0, 0, 1, ...Array(typedFeatureCount * 3).fill(0)];
  const knownEvents = eventLookup.map((result) => new Set(result.eventTypes));
  const eventOn = knownEvents.map((types) => types.size > 0);
  const typedFeatures = vocabulary.types.flatMap((eventType) =>
    [1, 2, 0].map((dateIndex) => Number(knownEvents[dateIndex].has(eventType))),
  );
  if (vocabulary.includesOther) {
    const knownTypes = new Set(vocabulary.types);
    typedFeatures.push(...[1, 2, 0].map((dateIndex) =>
      Number([...knownEvents[dateIndex]].some((eventType) => !knownTypes.has(eventType))),
    ));
  }
  return [Number(eventOn[1]), Number(eventOn[2]), Number(eventOn[0]), 0, ...typedFeatures];
}

/** Pure point check used by temporal calendar tests and paired feature building. */
export function buildCalendarFeatureVector(
  rows: EventCalendarRow[],
  store: string,
  targetDate: string,
  originDate: string,
): number[] {
  dateTimestamp(targetDate);
  dateTimestamp(originDate);
  const calendar = createCalendarIndex(rows);
  return calendarFeatures(calendar, store, targetDate, originDate, calendarEventTypes(calendar));
}

export interface CalendarPlaceboBuildResult {
  status: "ready" | "unsupported";
  permutations: EventCalendarRow[][];
  reason: "insufficient-calendar-events" | "insufficient-within-stratum-dates" | "insufficient-unique-shuffles" | "resource-limit" | null;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Builds deterministic, within-store/snapshot/coverage/month/weekday event-date
 * placebos. Event types stay attached to their source event day, while dates
 * move by at least one week. Coverage declarations are copied unchanged.
 * This constructs inputs only; callers must refit the calendar model on each
 * placebo and must keep results diagnostic-only.
 */
export function buildCalendarPlacebos(
  rows: EventCalendarRow[],
  options: { permutations?: number; seed?: number } = {},
): CalendarPlaceboBuildResult {
  const permutationCount = options.permutations ?? 19;
  const seed = options.seed ?? 20_261_020;
  if (!Number.isInteger(permutationCount) || permutationCount < 1 || permutationCount > 99)
    throw new Error("Calendar placebo count must be an integer from 1 to 99.");
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff)
    throw new Error("Calendar placebo seed must be an unsigned 32-bit integer.");
  createCalendarIndex(rows);
  // This helper materializes one bounded calendar per permutation. Keep the
  // total allocation small even when a user imports an unusually wide file.
  if (rows.length > 5_000 || rows.length * permutationCount > 100_000)
    return { status: "unsupported", permutations: [], reason: "resource-limit" };

  type EventGroup = { date: string; snapshotKey: string };
  const eventsBySnapshotInterval = new Map<string, {
    store: string;
    availableFrom: string;
    coveredStart: string;
    coveredEnd: string;
    events: Set<string>;
  }>();
  for (const row of rows) {
    if (!row.eventDate || !row.eventType) continue;
    const key = JSON.stringify([row.store, row.availableFrom, row.coveredStart, row.coveredEnd]);
    const snapshot = eventsBySnapshotInterval.get(key) ?? {
      store: row.store,
      availableFrom: row.availableFrom,
      coveredStart: row.coveredStart,
      coveredEnd: row.coveredEnd,
      events: new Set<string>(),
    };
    snapshot.events.add(row.eventDate);
    eventsBySnapshotInterval.set(key, snapshot);
  }
  if (!eventsBySnapshotInterval.size)
    return { status: "unsupported", permutations: [], reason: "insufficient-calendar-events" };

  const strata = new Map<string, { candidates: string[]; events: EventGroup[] }>();
  let candidateDateCount = 0;
  for (const snapshot of eventsBySnapshotInterval.values()) {
    for (const date of snapshot.events) {
      const timestamp = dateTimestamp(date);
      const localDate = new Date(timestamp);
      const stratumKey = JSON.stringify([
        snapshot.store,
        snapshot.availableFrom,
        snapshot.coveredStart,
        snapshot.coveredEnd,
        localDate.getUTCMonth(),
        localDate.getUTCDay(),
      ]);
      const stratum = strata.get(stratumKey) ?? { candidates: [], events: [] };
      stratum.events.push({ date, snapshotKey: JSON.stringify([
        snapshot.store, snapshot.availableFrom, snapshot.coveredStart, snapshot.coveredEnd,
      ]) });
      strata.set(stratumKey, stratum);
    }
    const start = dateTimestamp(snapshot.coveredStart);
    const end = dateTimestamp(snapshot.coveredEnd);
    candidateDateCount += Math.floor((end - start) / DAY_MS) + 1;
    if (candidateDateCount > 250_000)
      return { status: "unsupported", permutations: [], reason: "resource-limit" };
    for (let timestamp = start; timestamp <= end; timestamp += DAY_MS) {
      const candidate = new Date(timestamp);
      const stratumKey = JSON.stringify([
        snapshot.store,
        snapshot.availableFrom,
        snapshot.coveredStart,
        snapshot.coveredEnd,
        candidate.getUTCMonth(),
        candidate.getUTCDay(),
      ]);
      const stratum = strata.get(stratumKey) ?? { candidates: [], events: [] };
      stratum.candidates.push(candidate.toISOString().slice(0, 10));
      strata.set(stratumKey, stratum);
    }
  }

  for (const stratum of strata.values()) {
    if (!stratum.events.length) continue;
    const original = new Set(stratum.events.map((event) => event.date));
    const alternatives = stratum.candidates.filter((date) => !original.has(date));
    if (alternatives.length < stratum.events.length)
      return { status: "unsupported", permutations: [], reason: "insufficient-within-stratum-dates" };
  }

  const random = seededRandom(seed);
  const unique = new Map<string, EventCalendarRow[]>();
  const maximumAttempts = Math.max(200, permutationCount * 100);
  for (let attempt = 0; attempt < maximumAttempts && unique.size < permutationCount; attempt += 1) {
    const assigned = new Map<string, string>();
    for (const stratum of strata.values()) {
      if (!stratum.events.length) continue;
      const original = new Set(stratum.events.map((event) => event.date));
      const alternatives = stratum.candidates.filter((date) => !original.has(date));
      for (let index = alternatives.length - 1; index > 0; index -= 1) {
        const swap = Math.floor(random() * (index + 1));
        [alternatives[index], alternatives[swap]] = [alternatives[swap], alternatives[index]];
      }
      stratum.events.forEach((event, index) =>
        assigned.set(JSON.stringify([event.snapshotKey, event.date]), alternatives[index]),
      );
    }
    const permutation = rows.map((row) => {
      if (!row.eventDate) return { ...row };
      const snapshotKey = JSON.stringify([
        row.store, row.availableFrom, row.coveredStart, row.coveredEnd,
      ]);
      return { ...row, eventDate: assigned.get(JSON.stringify([snapshotKey, row.eventDate])) ?? null };
    });
    const signature = permutation
      .filter((row) => row.eventDate)
      .map((row) => JSON.stringify([row.store, row.availableFrom, row.eventDate, row.eventType]))
      .sort()
      .join("\n");
    if (signature && !unique.has(signature)) unique.set(signature, permutation);
  }
  if (unique.size < permutationCount)
    return { status: "unsupported", permutations: [], reason: "insufficient-unique-shuffles" };
  return { status: "ready", permutations: [...unique.values()], reason: null };
}

function withCalendarFeatures(request: GlobalForecastRequest, calendar: CalendarIndex): GlobalForecastRequest {
  if (request.trainingStores.length !== request.training_features.length ||
    request.trainingOriginDates.length !== request.training_features.length ||
    request.trainingTargetDates.length !== request.training_features.length ||
    request.predictionTargetDates.length !== request.prediction_features.length ||
    request.observations.length !== request.prediction_features.length)
    throw new Error("Forecast calendar rows are not aligned with the paired experiment.");
  const eventTypes = calendarEventTypes(calendar);
  return {
    ...request,
    featureNames: [...request.featureNames, ...calendarFeatureNames, ...calendarTypeFeatureNames(eventTypes)],
    training_features: request.training_features.map((features, index) => [
      ...features,
      ...calendarFeatures(
        calendar,
        request.trainingStores[index],
        request.trainingTargetDates[index],
        request.trainingOriginDates[index],
        eventTypes,
      ),
    ]),
    prediction_features: request.prediction_features.map((features, index) => [
      ...features,
      ...calendarFeatures(
        calendar,
        request.observations[index].store,
        request.predictionTargetDates[index],
        request.originDate,
        eventTypes,
      ),
    ]),
  };
}

function dailyFeatureRow(
  series: PanelSeries,
  origin: number,
  horizonDay: number,
  storeId: number,
  categoryId: number,
): number[] | null {
  const values = cleanDemandWindow(
    series,
    origin - FEATURE_HISTORY_DAYS,
    origin,
  );
  if (!values || values.length !== FEATURE_HISTORY_DAYS) return null;
  const targetDate = series.dates[origin + horizonDay - 1];
  if (!targetDate) return null;
  const targetTimestamp = dateTimestamp(targetDate);
  const date = new Date(targetTimestamp);
  const dayOfWeek = date.getUTCDay();
  const dayOfYear = Math.floor((targetTimestamp - Date.UTC(date.getUTCFullYear(), 0, 1)) / DAY_MS);
  const mean = (days: number) =>
    values.slice(-days).reduce((sum, value) => sum + value, 0) / days;
  return [
    storeId,
    categoryId,
    horizonDay,
    values.at(-1)!,
    values.at(-7)!,
    values.at(-14)!,
    values.at(-28)!,
    values.at(-56)!,
    mean(7),
    mean(28),
    mean(56),
    values.slice(-28).filter((value) => value > 0).length,
    Math.sin((2 * Math.PI * dayOfWeek) / 7),
    Math.cos((2 * Math.PI * dayOfWeek) / 7),
    Math.sin((2 * Math.PI * dayOfYear) / 365.25),
    Math.cos((2 * Math.PI * dayOfYear) / 365.25),
  ];
}

function createSeriesFromSeriesSource(source: HistorySeriesSource): PanelSeries[] {
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  let totalSeries = 0;
  let firstPassRows = 0;
  let previousStore = "";
  let previousSku = "";
  for (const rows of source()) {
    if (!rows.length) continue;
    const firstRow = rows[0];
    if (!firstRow.store.trim() || !firstRow.sku.trim() || !firstRow.category.trim())
      throw new Error("Panel forecasting requires store, SKU and category values.");
    // HistoryStore.iterateSeries supplies SQLite's stable store/SKU order. Avoid
    // reimplementing SQLite's text collation here; validate adjacent duplicates.
    if (totalSeries && firstRow.store === previousStore && firstRow.sku === previousSku)
      throw new Error("History source returned a duplicate store/SKU series.");
    previousStore = firstRow.store;
    previousSku = firstRow.sku;
    let previousDate = "";
    for (const row of rows) {
      if (row.store !== firstRow.store || row.sku !== firstRow.sku)
        throw new Error("History source returned a mixed store/SKU series.");
      const time = dateTimestamp(row.date);
      if (row.date <= previousDate) throw new Error(`Duplicate history date: ${row.date}`);
      previousDate = row.date;
      if (row.category !== firstRow.category)
        throw new Error("Category changes within a series are not supported by this experiment.");
      if (!Number.isFinite(row.unitsSold) || row.unitsSold < 0)
        throw new Error("Historical units sold must be a non-negative number.");
      firstPassRows++;
      first = Math.min(first, time);
      last = Math.max(last, time);
    }
    totalSeries++;
  }
  if (!totalSeries) throw new Error("Historical sales are required.");
  if (last - first > 3653 * DAY_MS)
    throw new Error("Panel backtesting supports at most ten years of history.");
  const calendarDays = Math.floor((last - first) / DAY_MS) + 1;
  if (calendarDays * totalSeries > MAX_PANEL_CALENDAR_CELLS)
    throw new Error("Panel backtesting exceeds its calendar-cell limit.");
  const dates: string[] = [];
  for (let time = first; time <= last; time += DAY_MS)
    dates.push(new Date(time).toISOString().slice(0, 10));
  const dateIndexes = new Map(dates.map((date, index) => [date, index]));

  const result: PanelSeries[] = [];
  let secondPassSeries = 0;
  let secondPassRows = 0;
  for (const rows of source()) {
    if (!rows.length) continue;
    const firstRow = rows[0];
    secondPassSeries++;
    secondPassRows += rows.length;
    if (rows.some((row) => row.date < dates[0] || row.date > dates.at(-1)!))
      throw new Error("History source changed between panel forecast scans.");
    result.push(createPanelSeries(
      JSON.stringify([firstRow.store, firstRow.sku]),
      firstRow.store,
      firstRow.sku,
      firstRow.category,
      dates,
      dateIndexes,
      rows,
    ));
  }
  if (secondPassSeries !== totalSeries || secondPassRows !== firstPassRows)
    throw new Error("History source changed between panel forecast scans.");
  return result;
}

function createSeries(observations: HistoryInput): PanelSeries[] {
  if (typeof observations === "function") return createSeriesFromSeriesSource(observations);
  if (!observations.length) throw new Error("Historical sales are required.");
  const grouped = new Map<string, DemandObservation[]>();
  const seen = new Set<string>();
  for (const row of observations) {
    dateTimestamp(row.date);
    if (!row.store.trim() || !row.sku.trim() || !row.category.trim())
      throw new Error("Panel forecasting requires store, SKU and category values.");
    if (!Number.isFinite(row.unitsSold) || row.unitsSold < 0)
      throw new Error("Historical units sold must be a non-negative number.");
    const key = JSON.stringify([row.store, row.sku]);
    const dateKey = `${key}\u0000${row.date}`;
    if (seen.has(dateKey)) throw new Error(`Duplicate history date: ${row.date}`);
    seen.add(dateKey);
    const rows = grouped.get(key) ?? [];
    rows.push(row);
    grouped.set(key, rows);
  }
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const row of observations) {
    const time = dateTimestamp(row.date);
    first = Math.min(first, time);
    last = Math.max(last, time);
  }
  if (last - first > 3653 * DAY_MS)
    throw new Error("Panel backtesting supports at most ten years of history.");
  const calendarDays = Math.floor((last - first) / DAY_MS) + 1;
  if (calendarDays * grouped.size > MAX_PANEL_CALENDAR_CELLS)
    throw new Error("Panel backtesting exceeds its calendar-cell limit.");
  const dates: string[] = [];
  for (let time = first; time <= last; time += DAY_MS)
    dates.push(new Date(time).toISOString().slice(0, 10));
  const dateIndexes = new Map(dates.map((date, index) => [date, index]));

  return [...grouped.entries()].map(([key, rows]) => {
    const categories = new Set(rows.map((row) => row.category));
    if (categories.size !== 1)
      throw new Error("Category changes within a series are not supported by this experiment.");
    return createPanelSeries(
      key,
      rows[0].store,
      rows[0].sku,
      rows[0].category,
      dates,
      dateIndexes,
      rows,
    );
  });
}

const coldStartFeatureNames = [
  "store_id", "horizon_day", "peer_count_log",
  "peer_lag_1", "peer_lag_7", "peer_lag_14", "peer_lag_28", "peer_lag_56",
  "peer_mean_7", "peer_mean_28", "peer_mean_56", "peer_nonzero_28",
  "dow_sin", "dow_cos", "year_sin", "year_cos",
] as const;
const coldStartCatalogFeatureNames = [
  ...coldStartFeatureNames,
  "assortment_category_id",
  "assortment_brand_id",
] as const;

interface CatalogDescriptor {
  snapshotDate: string;
  category: string | null;
  brand: string | null;
}
interface CatalogIndex {
  byItem: Map<string, CatalogDescriptor[]>;
  completeSnapshotDatesByStore: Map<string, string[]>;
}

function catalogKey(store: string, sku: string) {
  return JSON.stringify([store, sku]);
}

function createCatalogIndex(rows: AssortmentSnapshotRow[] = []): CatalogIndex {
  if (rows.length > 250_000) throw new Error("Assortment snapshots exceed 250,000 rows.");
  const byItem: CatalogIndex["byItem"] = new Map();
  const completeSnapshotDatesByStore: CatalogIndex["completeSnapshotDatesByStore"] = new Map();
  const seen = new Set<string>();
  const coverageByStoreDate = new Map<string, boolean>();
  for (const row of rows) {
    dateTimestamp(row.snapshotDate);
    if (!row.store.trim() || row.store.length > 80 || !/^[a-zA-Z0-9_-]{1,40}$/.test(row.sku) ||
      typeof row.coverageComplete !== "boolean" ||
      (row.category !== null && typeof row.category !== "string") ||
      (row.brand !== null && typeof row.brand !== "string"))
      throw new Error("Invalid assortment snapshot row.");
    const key = `${catalogKey(row.store, row.sku)}:${row.snapshotDate}`;
    if (seen.has(key)) throw new Error("Duplicate product in an assortment snapshot.");
    seen.add(key);
    const coverageKey = `${row.store}:${row.snapshotDate}`;
    const priorCoverage = coverageByStoreDate.get(coverageKey);
    if (priorCoverage !== undefined && priorCoverage !== row.coverageComplete)
      throw new Error("Assortment snapshot coverage must be consistent for each store and date.");
    coverageByStoreDate.set(coverageKey, row.coverageComplete);
    const bucket = byItem.get(catalogKey(row.store, row.sku)) ?? [];
    bucket.push({ snapshotDate: row.snapshotDate, category: row.category, brand: row.brand });
    byItem.set(catalogKey(row.store, row.sku), bucket);
    if (row.coverageComplete) {
      const dates = completeSnapshotDatesByStore.get(row.store) ?? [];
      if (!dates.includes(row.snapshotDate)) dates.push(row.snapshotDate);
      completeSnapshotDatesByStore.set(row.store, dates);
    }
  }
  for (const bucket of byItem.values()) bucket.sort((left, right) => left.snapshotDate.localeCompare(right.snapshotDate));
  for (const dates of completeSnapshotDatesByStore.values()) dates.sort();
  return { byItem, completeSnapshotDatesByStore };
}

/** A complete snapshot omission makes an earlier descriptor unknown as of that date.
 * Incomplete snapshot gaps remain unknown and never erase affirmative observations. */
function descriptorAt(index: CatalogIndex, store: string, sku: string, origin: string): CatalogDescriptor | null {
  const latestAtOrBefore = <T extends { snapshotDate: string }>(rows: T[] | undefined) => {
    if (!rows) return undefined;
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (rows[middle].snapshotDate <= origin) low = middle + 1;
      else high = middle;
    }
    return low ? rows[low - 1] : undefined;
  };
  const descriptor = latestAtOrBefore(index.byItem.get(catalogKey(store, sku)));
  if (!descriptor) return null;
  const completeDates = index.completeSnapshotDatesByStore.get(store);
  if (!completeDates) return descriptor;
  let low = 0;
  let high = completeDates.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (completeDates[middle] <= origin) low = middle + 1;
    else high = middle;
  }
  return low && completeDates[low - 1] > descriptor.snapshotDate ? null : descriptor;
}

/** Add catalog descriptors observed no later than each training/prediction origin.
 * This is an ablation candidate; it never changes production order quantities. */
function buildCatalogColdStartRequest(
  base: GlobalForecastRequest,
  catalog: CatalogIndex,
): GlobalForecastRequest | null {
  const eligibleCategories = new Set<string>();
  const eligibleBrands = new Set<string>();
  for (const rows of catalog.byItem.values()) for (const row of rows) {
    if (row.snapshotDate > base.originDate) continue;
    if (row.category) eligibleCategories.add(row.category);
    if (row.brand) eligibleBrands.add(row.brand);
  }
  const categoryIds = new Map([...eligibleCategories].sort().map((value, index) => [value, index + 1]));
  const brandIds = new Map([...eligibleBrands].sort().map((value, index) => [value, index + 1]));
  const trainingFeatures = base.training_features.map((features, rowIndex) => {
    const descriptor = descriptorAt(catalog, base.trainingStores[rowIndex], base.trainingSkus[rowIndex], base.trainingOriginDates[rowIndex]);
    return [...features, descriptor?.category ? categoryIds.get(descriptor.category) ?? 0 : 0,
      descriptor?.brand ? brandIds.get(descriptor.brand) ?? 0 : 0];
  });
  const predictionDescriptors = base.observations.map((row) =>
    descriptorAt(catalog, row.store, row.sku, base.originDate),
  );
  const predictionFeatures = base.prediction_features.map((features, rowIndex) => {
    const descriptor = predictionDescriptors[rowIndex];
    return [...features, descriptor?.category ? categoryIds.get(descriptor.category) ?? 0 : 0,
      descriptor?.brand ? brandIds.get(descriptor.brand) ?? 0 : 0];
  });
  const trainingSupport = trainingFeatures.filter((row) => row.at(-2)! > 0 || row.at(-1)! > 0).length;
  const supportRows = predictionFeatures.filter((row) => row.at(-2)! > 0 || row.at(-1)! > 0).length;
  const categoryRows = predictionFeatures.filter((row) => row.at(-2)! > 0).length;
  const brandRows = predictionFeatures.filter((row) => row.at(-1)! > 0).length;
  if (!trainingSupport || !supportRows) return null;
  if (trainingFeatures.some((row) => row.length !== coldStartCatalogFeatureNames.length || row.some((value) => !Number.isFinite(value))) ||
    predictionFeatures.some((row) => row.length !== coldStartCatalogFeatureNames.length || row.some((value) => !Number.isFinite(value))))
    return null;
  return {
    ...base,
    featureNames: coldStartCatalogFeatureNames,
    training_features: trainingFeatures,
    prediction_features: predictionFeatures,
    categorical_feature_indices: [0, coldStartFeatureNames.length, coldStartFeatureNames.length + 1],
    coldStartCatalogRequest: null,
    coldStartCatalogSupportRows: supportRows,
    coldStartCatalogCategoryRows: categoryRows,
    coldStartCatalogBrandRows: brandRows,
  };
}

interface StorePeerHistory {
  count: number;
  sums: number[];
  bySku: Map<string, number[]>;
}

function summarizeHistory(item: PanelSeries, origin: number): number[] | null {
  const values = cleanDemandWindow(
    item,
    origin - FEATURE_HISTORY_DAYS,
    origin,
  );
  if (!values || values.length !== FEATURE_HISTORY_DAYS) return null;
  const mean = (days: number) =>
    values.slice(-days).reduce((sum, value) => sum + value, 0) / days;
  const summary = [
    values.at(-1)!, values.at(-7)!, values.at(-14)!, values.at(-28)!, values.at(-56)!,
    mean(7), mean(28), mean(56), values.slice(-28).filter((value) => value > 0).length,
  ];
  return summary.every(Number.isFinite) ? summary : null;
}

/** Point-in-time peer history, with no target-date outcome used for membership. */
function storePeerHistories(
  series: PanelSeries[],
  origin: number,
  heldOutSkus: Set<string>,
): Map<string, StorePeerHistory> {
  const result = new Map<string, StorePeerHistory>();
  for (const item of series) {
    if (heldOutSkus.has(item.sku)) continue;
    const summary = summarizeHistory(item, origin);
    if (!summary) continue;
    const store = result.get(item.store) ?? {
      count: 0,
      sums: Array.from({ length: summary.length }, () => 0),
      bySku: new Map<string, number[]>(),
    };
    store.count += 1;
    summary.forEach((value, index) => { store.sums[index] += value; });
    store.bySku.set(item.sku, summary);
    result.set(item.store, store);
  }
  return result;
}

function coldStartFeatureRow(
  item: PanelSeries,
  targetIndex: number,
  horizonDay: number,
  storeId: number,
  peers: StorePeerHistory | undefined,
): { features: number[]; peerRate: number } | null {
  if (!peers) return null;
  const own = peers.bySku.get(item.sku);
  const peerCount = peers.count - Number(Boolean(own));
  if (peerCount < 1) return null;
  const targetDate = item.dates[targetIndex];
  if (!targetDate) return null;
  const peerMeans = peers.sums.map((sum, index) =>
    (sum - (own?.[index] ?? 0)) / peerCount,
  );
  if (peerMeans.some((value) => !Number.isFinite(value) || value < 0)) return null;
  const timestamp = dateTimestamp(targetDate);
  const date = new Date(timestamp);
  const dayOfWeek = date.getUTCDay();
  const dayOfYear = Math.floor((timestamp - Date.UTC(date.getUTCFullYear(), 0, 1)) / DAY_MS);
  return {
    features: [
      storeId,
      horizonDay,
      Math.log1p(peerCount),
      ...peerMeans,
      Math.sin((2 * Math.PI * dayOfWeek) / 7),
      Math.cos((2 * Math.PI * dayOfWeek) / 7),
      Math.sin((2 * Math.PI * dayOfYear) / 365.25),
      Math.cos((2 * Math.PI * dayOfYear) / 365.25),
    ],
    peerRate: peerMeans[6],
  };
}

function selectColdStartHoldouts(series: PanelSeries[], origin: number): string[] {
  const knownSkus = [...new Set(series.filter((item) =>
    hasObservedBefore(item, origin),
  ).map((item) => item.sku))].sort();
  if (knownSkus.length < 5) return [];
  const selected = knownSkus.filter((sku) => stableSkuHash(sku) % 5 === 0);
  return selected.length
    ? selected
    : [knownSkus.reduce((best, sku) => stableSkuHash(sku) < stableSkuHash(best) ? sku : best)];
}

/**
 * Diagnostic-only transfer fit. It erases held-out identities globally and
 * learns from store/calendar/peer context; it never uses target history or category.
 */
function buildColdStartRequest(
  series: PanelSeries[],
  origin: number,
  horizonDays: number,
  trainingOriginStride: number,
): GlobalForecastRequest | null {
  const heldOutSkus = selectColdStartHoldouts(series, origin);
  if (!heldOutSkus.length) return null;
  const heldOut = new Set(heldOutSkus);
  const currentPeers = storePeerHistories(series, origin, heldOut);
  const stores = [...currentPeers.keys()].sort();
  if (!stores.length) return null;
  const storeIds = new Map(stores.map((store, index) => [store, index]));
  const training_features: number[][] = [];
  const targets: number[] = [];
  const trainingOriginDates: string[] = [];
  const trainingTargetDates: string[] = [];
  const trainingSkus: string[] = [];
  const trainingStores: string[] = [];

  for (
    let historicalOrigin = FEATURE_HISTORY_DAYS;
    historicalOrigin + horizonDays <= origin;
    historicalOrigin += trainingOriginStride
  ) {
    const peersByStore = storePeerHistories(series, historicalOrigin, heldOut);
    for (const item of series) {
      if (heldOut.has(item.sku)) continue;
      const storeId = storeIds.get(item.store);
      if (storeId === undefined) continue;
      const peers = peersByStore.get(item.store);
      for (let offset = 1; offset <= horizonDays; offset += 1) {
        const targetIndex = historicalOrigin + offset - 1;
        if (targetIndex >= origin) break;
        const actual = demandAt(item, targetIndex);
        if (actual === null || actual === undefined) continue;
        const row = coldStartFeatureRow(
          item, targetIndex, offset, storeId, peers,
        );
        if (!row) continue;
        training_features.push(row.features);
        targets.push(actual);
        trainingOriginDates.push(item.dates[historicalOrigin]);
        trainingTargetDates.push(item.dates[targetIndex]);
        trainingSkus.push(item.sku);
        trainingStores.push(item.store);
        if (training_features.length > MAX_TRAINING_ROWS) return null;
      }
    }
  }
  if (training_features.length < MINIMUM_COLD_START_TRAINING_ROWS) return null;

  const prediction_features: number[][] = [];
  const predictionTargetDates: string[] = [];
  const predictionSkus: string[] = [];
  const expected: GlobalForecastRequest["observations"] = [];
  for (const item of series) {
    if (!heldOut.has(item.sku)) continue;
    const storeId = storeIds.get(item.store);
    if (storeId === undefined) continue;
    const peers = currentPeers.get(item.store);
    for (let offset = 1; offset <= horizonDays; offset += 1) {
      const targetIndex = origin + offset - 1;
      const point = pointAt(item, targetIndex);
      if (!point || point.demand === null) continue;
      const row = coldStartFeatureRow(item, targetIndex, offset, storeId, peers);
      if (!row) continue;
      prediction_features.push(row.features);
      predictionTargetDates.push(point.date);
      predictionSkus.push(item.sku);
      expected.push({
        key: item.key,
        store: item.store,
        sku: item.sku,
        category: "",
        date: point.date,
        actual: point.demand,
        runRate28: row.peerRate,
        seasonalNaive7: 0,
        demandPattern: "unclassified",
      });
      if (prediction_features.length > MAX_PREDICTION_ROWS) return null;
    }
  }
  if (
    training_features.length !== targets.length ||
    training_features.length !== trainingOriginDates.length ||
    training_features.length !== trainingTargetDates.length ||
    training_features.length !== trainingSkus.length ||
    training_features.length !== trainingStores.length ||
    prediction_features.length !== predictionTargetDates.length ||
    prediction_features.length !== predictionSkus.length ||
    prediction_features.length !== expected.length ||
    !prediction_features.length ||
    (training_features.length + prediction_features.length) * coldStartFeatureNames.length >
      MAX_EXPERIMENT_WORKER_CELLS)
    return null;
  const request: GlobalForecastRequest = {
    originDate: series[0].dates[origin],
    featureNames: coldStartFeatureNames,
    training_features,
    targets,
    trainingOriginDates,
    trainingTargetDates,
    trainingSkus,
    trainingStores,
    prediction_features,
    predictionTargetDates,
    predictionSkus,
    identityExcludedSeries: 0,
    unseenSkuHoldoutSkus: [],
    coldStartHoldoutSkus: heldOutSkus,
    coldStartRequest: null,
    coldStartCatalogRequest: null,
    coldStartCatalogSupportRows: 0,
    coldStartCatalogCategoryRows: 0,
    coldStartCatalogBrandRows: 0,
    categorical_feature_indices: [0],
    observations: expected,
  };
  return request;
}

/**
 * Creates common-origin worker requests for an experimental pooled direct-horizon
 * model. Each training row is built only from the 56 days before its historical
 * forecast origin and targets a date strictly before the outer origin.
 */
export function buildGlobalForecastRequests(
  observations: HistoryInput,
  options: {
    horizonDays: number;
    minimumOuterOrigins?: number;
    calendar?: EventCalendarRow[];
    assortment?: AssortmentSnapshotRow[];
    includeColdStart?: boolean;
  },
): GlobalForecastBuildResult {
  const { horizonDays } = options;
  const minimumOuterOrigins = options.minimumOuterOrigins ?? DEFAULT_MINIMUM_OUTER_ORIGINS;
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90)
    throw new Error("Forecast horizon must be an integer from 1 to 90 days.");
  if (!Number.isInteger(minimumOuterOrigins) || minimumOuterOrigins < 2 || minimumOuterOrigins > 100)
    throw new Error("Minimum outer origins must be an integer from 2 to 100.");
  const calendarIndex = options.calendar ? createCalendarIndex(options.calendar) : null;
  const calendarFeatureCount = calendarIndex
    ? calendarFeatureNames.length + calendarTypeFeatureNames(calendarEventTypes(calendarIndex)).length
    : 0;
  const catalogIndex = options.assortment?.length ? createCatalogIndex(options.assortment) : null;
  const series = createSeries(observations);
  const calendarDays = series[0].dates.length;
  const totalSeries = series.length;
  const trainingOriginStride = Math.max(TRAIN_ORIGIN_STRIDE_DAYS, horizonDays);
  const minimumOuterIndex =
    FEATURE_HISTORY_DAYS + trainingOriginStride * (MINIMUM_TRAINING_ORIGINS - 1) + horizonDays;
  const validOrigins: number[] = [];
  for (
    let origin = minimumOuterIndex;
    origin + horizonDays <= calendarDays;
    origin += horizonDays
  )
    validOrigins.push(origin);
  if (validOrigins.length < minimumOuterOrigins)
    return { status: "insufficient-origins", horizonDays, minimumOuterOrigins, totalSeries, requests: [] };

  const selectedOrigins = validOrigins.slice(-MAX_OUTER_ORIGINS);
  const requests: GlobalForecastRequest[] = [];
  let totalWorkerCells = 0;
  for (const origin of selectedOrigins) {
    // Training membership is determined only by history available at this
    // origin. Future holdout cleanliness may select scored rows, but must not
    // select which series contribute historical rows to the pooled model.
    const trainingSeries = series.filter((item) =>
      isCleanRange(item, origin - FEATURE_HISTORY_DAYS, origin),
    );
    const scoringCandidates = trainingSeries.filter((item) => {
      return isCleanRange(item, origin, origin + horizonDays);
    });
    const stores = [...new Set(trainingSeries.map((item) => item.store))].sort();
    const categories = [...new Set(trainingSeries.map((item) => item.category))].sort();
    if (stores.length > 1000 || categories.length > 128)
      return { status: "limits-exceeded", horizonDays, minimumOuterOrigins, totalSeries, requests: [] };
    const storeIds = new Map(stores.map((store, index) => [store, index]));
    const categoryIds = new Map(categories.map((category, index) => [category, index]));
    const training_features: number[][] = [];
    const targets: number[] = [];
    const trainingOriginDates: string[] = [];
    const trainingTargetDates: string[] = [];
    const trainingSkus: string[] = [];
    const trainingStores: string[] = [];
    const prediction_features: number[][] = [];
    const predictionTargetDates: string[] = [];
    const predictionSkus: string[] = [];
    const expected: GlobalForecastRequest["observations"] = [];

    for (const item of trainingSeries) {
      const storeId = storeIds.get(item.store)!;
      const categoryId = categoryIds.get(item.category)!;
      for (
        let historicalOrigin = FEATURE_HISTORY_DAYS;
        historicalOrigin + horizonDays <= origin;
        historicalOrigin += trainingOriginStride
      ) {
        for (let offset = 1; offset <= horizonDays; offset += 1) {
          const targetIndex = historicalOrigin + offset - 1;
          const actual = demandAt(item, targetIndex);
          if (actual === null || actual === undefined) continue;
          const row = dailyFeatureRow(item, historicalOrigin, offset, storeId, categoryId);
          if (!row) continue;
          training_features.push(row);
          targets.push(actual);
          trainingOriginDates.push(item.dates[historicalOrigin]);
          trainingTargetDates.push(item.dates[targetIndex]);
          trainingSkus.push(item.sku);
          trainingStores.push(item.store);
          if (training_features.length > MAX_TRAINING_ROWS)
            return { status: "limits-exceeded", horizonDays, minimumOuterOrigins, totalSeries, requests: [] };
        }
      }
    }
    // Keep the paired score set inside LightGBM's observed categorical domain.
    // This is a seen-SKU ablation, not an unseen-SKU or cold-start evaluation.
    const trainedSkus = new Set(trainingSkus);
    const scoringSeries = scoringCandidates.filter((item) => trainedSkus.has(item.sku));
    if (!scoringSeries.length) continue;
    for (const item of scoringSeries) {
      const storeId = storeIds.get(item.store)!;
      const categoryId = categoryIds.get(item.category)!;
      const recentHistory = cleanDemandWindow(
        item,
        origin - FEATURE_HISTORY_DAYS,
        origin,
      )!;
      const demandPattern = classifyDemandPattern(recentHistory);
      const runRate = forecastDailyValues(recentHistory, "run-rate-28", horizonDays, 7);
      const seasonal = forecastDailyValues(recentHistory, "seasonal-naive", horizonDays, 7);
      for (let offset = 1; offset <= horizonDays; offset += 1) {
        const row = dailyFeatureRow(item, origin, offset, storeId, categoryId);
        if (!row) continue;
        prediction_features.push(row);
        const point = pointAt(item, origin + offset - 1);
        if (!point || point.demand === null)
          throw new Error("Clean panel scoring rows changed during request construction.");
        predictionTargetDates.push(point.date);
        predictionSkus.push(item.sku);
        expected.push({
          key: item.key,
          store: item.store,
          sku: item.sku,
          category: item.category,
          date: point.date,
          actual: point.demand!,
          runRate28: runRate[offset - 1],
          seasonalNaive7: seasonal[offset - 1],
          demandPattern,
        });
        if (prediction_features.length > MAX_PREDICTION_ROWS)
          return { status: "limits-exceeded", horizonDays, minimumOuterOrigins, totalSeries, requests: [] };
      }
    }
    if (!training_features.length || prediction_features.length > MAX_PREDICTION_ROWS)
      return { status: "limits-exceeded", horizonDays, minimumOuterOrigins, totalSeries, requests: [] };
    const unseenSkuHoldoutSkus = selectUnseenSkuHoldoutSkus(expected);
    const unseenSkuHoldoutSet = new Set(unseenSkuHoldoutSkus);
    const coldStartRequest = options.includeColdStart === false
      ? null
      : buildColdStartRequest(series, origin, horizonDays, trainingOriginStride);
    const coldStartCatalogRequest = coldStartRequest && catalogIndex
      ? buildCatalogColdStartRequest(coldStartRequest, catalogIndex)
      : null;
    totalWorkerCells +=
      (training_features.length + prediction_features.length) *
      (options.calendar?.length
        ? featureNames.length * 3 + calendarFeatureCount + 1
        : featureNames.length * 2 + 1) +
      (unseenSkuHoldoutSet.size
        ? (trainingSkus.filter((sku) => !unseenSkuHoldoutSet.has(sku)).length +
          predictionSkus.filter((sku) => unseenSkuHoldoutSet.has(sku)).length) * featureNames.length
        : 0) +
      (coldStartRequest
        ? (coldStartRequest.training_features.length + coldStartRequest.prediction_features.length) *
          coldStartFeatureNames.length
        : 0) +
      (coldStartCatalogRequest
        ? (coldStartCatalogRequest.training_features.length + coldStartCatalogRequest.prediction_features.length) *
          coldStartCatalogFeatureNames.length
        : 0);
    if (totalWorkerCells > MAX_EXPERIMENT_WORKER_CELLS)
      return { status: "limits-exceeded", horizonDays, minimumOuterOrigins, totalSeries, requests: [] };
    requests.push({
      originDate: series[0].dates[origin],
      featureNames,
      training_features,
      targets,
      trainingOriginDates,
      trainingTargetDates,
      trainingSkus,
      trainingStores,
      prediction_features,
      predictionTargetDates,
      predictionSkus,
      identityExcludedSeries: new Set(
        scoringCandidates.filter((item) => !trainedSkus.has(item.sku)).map((item) => item.key),
      ).size,
      unseenSkuHoldoutSkus,
      coldStartHoldoutSkus: coldStartRequest?.coldStartHoldoutSkus ?? [],
      coldStartRequest,
      coldStartCatalogRequest,
      coldStartCatalogSupportRows: coldStartCatalogRequest?.coldStartCatalogSupportRows ?? 0,
      coldStartCatalogCategoryRows: coldStartCatalogRequest?.coldStartCatalogCategoryRows ?? 0,
      coldStartCatalogBrandRows: coldStartCatalogRequest?.coldStartCatalogBrandRows ?? 0,
      categorical_feature_indices: [0, 1],
      observations: expected,
    });
  }

  return {
    status: requests.length >= minimumOuterOrigins ? "ready" : "insufficient-clean-history",
    horizonDays,
    minimumOuterOrigins,
    totalSeries,
    requests,
  };
}

/** Stable FNV-1a over Unicode code points for reproducible SKU partitions. */
function stableSkuHash(value: string): number {
  let hash = 0x811c9dc5;
  for (const character of value) {
    hash ^= character.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function selectUnseenSkuHoldoutSkus(
  observations: GlobalForecastRequest["observations"],
): string[] {
  const skus = [...new Set(observations.map((row) => row.sku))].sort();
  if (skus.length < 5) return [];
  const selected = skus.filter((sku) => stableSkuHash(sku) % 5 === 0);
  return selected.length
    ? selected
    : [skus.reduce((best, sku) => stableSkuHash(sku) < stableSkuHash(best) ? sku : best)];
}

/**
 * Paired warm-start unseen-identity request: hold out selected SKU labels from
 * every training origin across stores, while retaining their legitimate 56-day
 * prediction features. This does not simulate a zero-history cold start.
 */
function buildUnseenSkuRequest(
  request: GlobalForecastRequest,
): GlobalForecastRequest | null {
  const heldOut = new Set(request.unseenSkuHoldoutSkus);
  if (heldOut.size === 0 ||
    request.trainingSkus.length !== request.training_features.length ||
    request.trainingSkus.length !== request.targets.length ||
    request.trainingSkus.length !== request.trainingOriginDates.length ||
    request.trainingSkus.length !== request.trainingTargetDates.length ||
    request.trainingSkus.length !== request.trainingStores.length ||
    request.predictionSkus.length !== request.prediction_features.length ||
    request.predictionSkus.length !== request.predictionTargetDates.length ||
    request.predictionSkus.length !== request.observations.length ||
    request.observations.some((row, index) => row.sku !== request.predictionSkus[index]))
    return null;
  const trainingIndexes = request.trainingSkus
    .map((sku, index) => heldOut.has(sku) ? -1 : index)
    .filter((index) => index >= 0);
  const predictionIndexes = request.predictionSkus
    .map((sku, index) => heldOut.has(sku) ? index : -1)
    .filter((index) => index >= 0);
  if (!trainingIndexes.length || !predictionIndexes.length) return null;
  const pick = <T,>(rows: T[], indexes: number[]) => indexes.map((index) => rows[index]);
  return {
    ...request,
    training_features: pick(request.training_features, trainingIndexes),
    targets: pick(request.targets, trainingIndexes),
    trainingOriginDates: pick(request.trainingOriginDates, trainingIndexes),
    trainingTargetDates: pick(request.trainingTargetDates, trainingIndexes),
    trainingSkus: pick(request.trainingSkus, trainingIndexes),
    trainingStores: pick(request.trainingStores, trainingIndexes),
    prediction_features: pick(request.prediction_features, predictionIndexes),
    predictionTargetDates: pick(request.predictionTargetDates, predictionIndexes),
    predictionSkus: pick(request.predictionSkus, predictionIndexes),
    observations: pick(request.observations, predictionIndexes),
  };
}

function metricFor(errors: number[], actuals: number[]): GlobalForecastMetrics {
  const totalActual = actuals.reduce((sum, value) => sum + value, 0);
  const absoluteError = errors.reduce((sum, value) => sum + Math.abs(value), 0);
  return {
    rows: errors.length,
    mae: errors.length
      ? absoluteError / errors.length
      : null,
    wape: totalActual > 0 ? absoluteError / totalActual : null,
    biasPercent: totalActual > 0
      ? errors.reduce((sum, value) => sum + value, 0) / totalActual
      : null,
  };
}

export interface CalendarPlaceboBacktestResult {
  status:
    | "diagnostic-only"
    | "insufficient-clean-history"
    | "insufficient-origins"
    | "limits-exceeded"
    | "unsupported";
  reason: CalendarPlaceboBuildResult["reason"] | "zero-actual-window" | null;
  horizonDays: number;
  seed: number;
  permutationsRequested: number;
  permutationsScored: number;
  outerOrigins: number;
  baselineMeanWape: number | null;
  calendarMeanWape: number | null;
  actualMeanUplift: number | null;
  empiricalPValue: number | null;
  origins: Array<{
    originDate: string;
    rows: number;
    baselineWape: number;
    calendarWape: number;
    uplift: number;
    knownCalendarRows: number;
    unknownCalendarRows: number;
  }>;
  placeboUplifts: number[];
}

export interface CalendarPlaceboProgress {
  completedFits: number;
  totalFits: number;
  originDate: string;
  variant: "baseline" | "calendar" | "placebo";
  permutation: number | null;
}

/**
 * Refits the calendar challenger on each deterministic label shuffle over the
 * same latest eligible outer origins. The primary statistic is the
 * equal-weight mean per-origin WAPE gain over the no-calendar model.
 */
export async function runCalendarPlaceboBacktest(
  observations: HistoryInput,
  options: {
    horizonDays: number;
    calendar: EventCalendarRow[];
    permutations?: number;
    seed?: number;
  },
  predict: (request: GlobalForecastRequest, signal?: AbortSignal) => Promise<number[]>,
  signal?: AbortSignal,
  onProgress?: (progress: CalendarPlaceboProgress) => void,
): Promise<CalendarPlaceboBacktestResult> {
  const permutationsRequested = options.permutations ?? 19;
  const seed = options.seed ?? 20_261_020;
  const built = buildGlobalForecastRequests(observations, {
    horizonDays: options.horizonDays,
    minimumOuterOrigins: 8,
    calendar: options.calendar,
    includeColdStart: false,
  });
  const emptyResult = (
    status: CalendarPlaceboBacktestResult["status"],
    reason: CalendarPlaceboBacktestResult["reason"],
  ): CalendarPlaceboBacktestResult => ({
    status,
    reason,
    horizonDays: options.horizonDays,
    seed,
    permutationsRequested,
    permutationsScored: 0,
    outerOrigins: 0,
    baselineMeanWape: null,
    calendarMeanWape: null,
    actualMeanUplift: null,
    empiricalPValue: null,
    origins: [],
    placeboUplifts: [],
  });
  if (built.status !== "ready") return emptyResult(built.status, null);
  const shuffled = buildCalendarPlacebos(options.calendar, {
    permutations: permutationsRequested,
    seed,
  });
  if (shuffled.status !== "ready") return emptyResult("unsupported", shuffled.reason);
  const requests = built.requests.slice(-12);
  const calendarIndex = createCalendarIndex(options.calendar);
  const actualUplifts: number[] = [];
  const baselineWapes: number[] = [];
  const calendarWapes: number[] = [];
  const placeboUplifts: number[] = [];
  const origins: CalendarPlaceboBacktestResult["origins"] = [];
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const totalFits = requests.length * (2 + permutationsRequested);
  let completedFits = 0;

  const runVariant = async (
    request: GlobalForecastRequest,
    variant: CalendarPlaceboProgress["variant"],
    permutation: number | null,
  ) => {
    if (signal?.aborted) throw new Error("Calendar placebo experiment was cancelled.");
    const predictions = await predict(request, signal);
    completedFits += 1;
    onProgress?.({ completedFits, totalFits, originDate: request.originDate, variant, permutation });
    if (predictions.length !== request.observations.length ||
      predictions.some((value) => !Number.isFinite(value) || value < 0))
      throw new Error("Calendar placebo worker returned an invalid result.");
    return predictions;
  };

  const baselineByOrigin: number[] = [];
  for (const request of requests) {
    if (signal?.aborted) throw new Error("Calendar placebo experiment was cancelled.");
    const actuals = request.observations.map((row) => row.actual);
    const actualTotal = actuals.reduce((sum, value) => sum + value, 0);
    if (actualTotal <= 0) return emptyResult("unsupported", "zero-actual-window");
    const baselinePredictions = await runVariant(request, "baseline", null);
    const baseline = metricFor(
      baselinePredictions.map((value, index) => value - actuals[index]), actuals,
    );
    if (baseline.wape === null) return emptyResult("unsupported", "zero-actual-window");
    const actualCalendarRequest = withCalendarFeatures(request, calendarIndex);
    const actualCalendarPredictions = await runVariant(actualCalendarRequest, "calendar", null);
    const actualCalendar = metricFor(
      actualCalendarPredictions.map((value, index) => value - actuals[index]), actuals,
    );
    if (actualCalendar.wape === null) return emptyResult("unsupported", "zero-actual-window");
    const unknownRows = actualCalendarRequest.prediction_features
      .filter((row) => row.at(-1) === 1).length;
    const knownRows = actualCalendarRequest.prediction_features.length - unknownRows;
    const uplift = baseline.wape - actualCalendar.wape;
    baselineWapes.push(baseline.wape);
    baselineByOrigin.push(baseline.wape);
    calendarWapes.push(actualCalendar.wape);
    actualUplifts.push(uplift);
    origins.push({
      originDate: request.originDate,
      rows: actuals.length,
      baselineWape: baseline.wape,
      calendarWape: actualCalendar.wape,
      uplift,
      knownCalendarRows: knownRows,
      unknownCalendarRows: unknownRows,
    });

  }
  // Fit one placebo at a time across all common origins, retaining only its
  // aggregate statistic instead of 19 * origins intermediate metric arrays.
  for (let permutation = 0; permutation < shuffled.permutations.length; permutation += 1) {
    const placeboCalendar = createCalendarIndex(shuffled.permutations[permutation]);
    const perOriginUplifts: number[] = [];
    for (let originIndex = 0; originIndex < requests.length; originIndex += 1) {
      const request = requests[originIndex];
      const actuals = request.observations.map((row) => row.actual);
      const unknownRows = origins[originIndex].unknownCalendarRows;
      const placeboRequest = withCalendarFeatures(request, placeboCalendar);
      const placeboUnknownRows = placeboRequest.prediction_features
        .filter((row) => row.at(-1) === 1).length;
      if (placeboUnknownRows !== unknownRows)
        throw new Error("Calendar placebo changed the paired coverage mask.");
      const predictions = await runVariant(placeboRequest, "placebo", permutation + 1);
      const metric = metricFor(
        predictions.map((value, index) => value - actuals[index]), actuals,
      );
      if (metric.wape === null) return emptyResult("unsupported", "zero-actual-window");
      perOriginUplifts.push(baselineByOrigin[originIndex] - metric.wape);
    }
    placeboUplifts.push(mean(perOriginUplifts));
  }
  const actualMeanUplift = mean(actualUplifts);
  const scoredPlacebos = placeboUplifts;
  const atLeastAsLarge = scoredPlacebos.filter((uplift) => uplift >= actualMeanUplift).length;
  return {
    status: "diagnostic-only",
    reason: null,
    horizonDays: options.horizonDays,
    seed,
    permutationsRequested,
    permutationsScored: scoredPlacebos.length,
    outerOrigins: requests.length,
    baselineMeanWape: mean(baselineWapes),
    calendarMeanWape: mean(calendarWapes),
    actualMeanUplift,
    empiricalPValue: (1 + atLeastAsLarge) / (scoredPlacebos.length + 1),
    origins,
    placeboUplifts: scoredPlacebos,
  };
}

/** Runs the candidate on common temporal holdouts; it cannot produce an order plan. */
export async function runGlobalForecastBacktest(
  observations: HistoryInput,
  options: { horizonDays: number; minimumOuterOrigins?: number; calendar?: EventCalendarRow[]; assortment?: AssortmentSnapshotRow[] },
  predict: (request: GlobalForecastRequest, signal?: AbortSignal) => Promise<number[]>,
): Promise<GlobalForecastBacktestResult> {
  const built = buildGlobalForecastRequests(observations, options);
  const calendarIndex = options.calendar?.length ? createCalendarIndex(options.calendar) : null;
  if (built.status !== "ready")
    return {
      status: built.status,
      horizonDays: built.horizonDays,
      minimumOuterOrigins: built.minimumOuterOrigins,
      totalSeries: built.totalSeries,
      calendarIncluded: calendarIndex !== null,
      calendarCoverage: null,
      origins: [],
      seriesResults: [],
      categoryResults: [],
      patternResults: [],
      aggregate: null,
    };

  const combined = {
    modelErrors: [] as number[],
    skuIdentityErrors: [] as number[],
    unseenSkuErrors: [] as number[],
    unseenSkuActuals: [] as number[],
    unseenSkuRunRateErrors: [] as number[],
    unseenSkuSeasonalErrors: [] as number[],
    unseenSkuNames: new Set<string>(),
    coldStartErrors: [] as number[],
    coldStartActuals: [] as number[],
    coldStartPeerRateErrors: [] as number[],
    coldStartZeroErrors: [] as number[],
    coldStartCatalogErrors: [] as number[],
    coldStartCatalogActuals: [] as number[],
    coldStartCatalogSupportRows: 0,
    coldStartCatalogCategoryRows: 0,
    coldStartCatalogBrandRows: 0,
    coldStartSkuNames: new Set<string>(),
    coldStartOriginCount: 0,
    runRateErrors: [] as number[],
    seasonalErrors: [] as number[],
    calendarErrors: [] as number[],
    calendarKnownRows: 0,
    calendarUnknownRows: 0,
    actuals: [] as number[],
  };
  const origins: GlobalForecastBacktestResult["origins"] = [];
  const seriesErrors = new Map<string, {
    store: string;
    sku: string;
    origins: Set<string>;
    modelErrors: number[];
    skuIdentityErrors: number[];
    runRateErrors: number[];
    seasonalErrors: number[];
    calendarErrors: number[];
    actuals: number[];
  }>();
  const categoryErrors = new Map<string, {
    store: string;
    category: string;
    skus: Set<string>;
    origins: Set<string>;
    modelErrors: number[];
    skuIdentityErrors: number[];
    runRateErrors: number[];
    seasonalErrors: number[];
    calendarErrors: number[];
    actuals: number[];
  }>();
  const patternErrors = new Map<GlobalDemandPattern, {
    series: Set<string>;
    origins: Set<string>;
    modelErrors: number[];
    skuIdentityErrors: number[];
    runRateErrors: number[];
    seasonalErrors: number[];
    calendarErrors: number[];
    actuals: number[];
  }>();
  const controller = new AbortController();
  const totalTimeout = setTimeout(() => controller.abort(), 120_000);
  try {
    for (const request of built.requests) {
      if (controller.signal.aborted) throw new Error("Forecast experiment timed out.");
      const predictions = await predict(request, controller.signal);
      const identityRequest = withSkuIdentityFeature(request);
      const identityPredictions = await predict(identityRequest, controller.signal);
      const unseenSkuRequest = buildUnseenSkuRequest(request);
      const unseenSkuPredictions = unseenSkuRequest
        ? await predict(unseenSkuRequest, controller.signal)
        : null;
      const coldStartRequest = request.coldStartRequest
        ? calendarIndex
          ? withCalendarFeatures(request.coldStartRequest, calendarIndex)
          : request.coldStartRequest
        : null;
      const coldStartPredictions = coldStartRequest
        ? await predict(coldStartRequest, controller.signal)
        : null;
      const coldStartCatalogRequest = request.coldStartCatalogRequest
        ? calendarIndex
          ? withCalendarFeatures(request.coldStartCatalogRequest, calendarIndex)
          : request.coldStartCatalogRequest
        : null;
      const coldStartCatalogPredictions = coldStartCatalogRequest
        ? await predict(coldStartCatalogRequest, controller.signal)
        : null;
      const calendarRequest = calendarIndex ? withCalendarFeatures(request, calendarIndex) : null;
      const calendarPredictions = calendarRequest
        ? await predict(calendarRequest, controller.signal)
        : null;
      if (predictions.length !== request.observations.length ||
        predictions.some((value) => !Number.isFinite(value) || value < 0) ||
        identityPredictions.length !== request.observations.length ||
        identityPredictions.some((value) => !Number.isFinite(value) || value < 0) ||
        (unseenSkuRequest && (!unseenSkuPredictions ||
          unseenSkuPredictions.length !== unseenSkuRequest.observations.length ||
          unseenSkuPredictions.some((value) => !Number.isFinite(value) || value < 0))) ||
        (coldStartRequest && (!coldStartPredictions ||
          coldStartPredictions.length !== coldStartRequest.observations.length ||
          coldStartPredictions.some((value) => !Number.isFinite(value) || value < 0))) ||
        (coldStartCatalogRequest && (!coldStartCatalogPredictions ||
          coldStartCatalogPredictions.length !== coldStartCatalogRequest.observations.length ||
          coldStartCatalogPredictions.some((value) => !Number.isFinite(value) || value < 0))) ||
        (calendarPredictions && (calendarPredictions.length !== request.observations.length ||
          calendarPredictions.some((value) => !Number.isFinite(value) || value < 0))))
        throw new Error("Forecast experiment returned an invalid result.");
      const actuals = request.observations.map((row) => row.actual);
      const errors = predictions.map((value, index) => value - actuals[index]);
      const skuIdentityErrors = identityPredictions.map((value, index) => value - actuals[index]);
      const unseenSkuActuals = unseenSkuRequest?.observations.map((row) => row.actual) ?? [];
      const unseenSkuErrors = unseenSkuRequest && unseenSkuPredictions
        ? unseenSkuPredictions.map((value, index) => value - unseenSkuActuals[index])
        : [];
      const unseenSkuRunRateErrors = unseenSkuRequest
        ? unseenSkuRequest.observations.map((row) => row.runRate28 - row.actual)
        : [];
      const unseenSkuSeasonalErrors = unseenSkuRequest
        ? unseenSkuRequest.observations.map((row) => row.seasonalNaive7 - row.actual)
        : [];
      const coldStartActuals = coldStartRequest?.observations.map((row) => row.actual) ?? [];
      const coldStartErrors = coldStartRequest && coldStartPredictions
        ? coldStartPredictions.map((value, index) => value - coldStartActuals[index])
        : [];
      const coldStartPeerRateErrors = coldStartRequest
        ? coldStartRequest.observations.map((row) => row.runRate28 - row.actual)
        : [];
      const coldStartZeroErrors = coldStartRequest
        ? coldStartRequest.observations.map((row) => -row.actual)
        : [];
      const coldStartCatalogActuals = coldStartCatalogRequest?.observations.map((row) => row.actual) ?? [];
      const coldStartCatalogErrors = coldStartCatalogRequest && coldStartCatalogPredictions
        ? coldStartCatalogPredictions.map((value, index) => value - coldStartCatalogActuals[index])
        : [];
      const runRateErrors = request.observations.map((row) => row.runRate28 - row.actual);
      const seasonalErrors = request.observations.map((row) => row.seasonalNaive7 - row.actual);
      const calendarErrors = calendarPredictions?.map((value, index) => value - actuals[index]) ?? [];
      const unknownFeatureIndex = calendarRequest?.featureNames.indexOf("calendar_unknown") ?? -1;
      const calendarUnknownRows = calendarRequest && unknownFeatureIndex >= 0
        ? calendarRequest.prediction_features.filter((row) => row[unknownFeatureIndex] === 1).length
        : 0;
      const calendarKnownRows = calendarRequest
        ? calendarRequest.prediction_features.length - calendarUnknownRows
        : 0;
      combined.modelErrors.push(...errors);
      combined.skuIdentityErrors.push(...skuIdentityErrors);
      combined.unseenSkuErrors.push(...unseenSkuErrors);
      combined.unseenSkuActuals.push(...unseenSkuActuals);
      combined.unseenSkuRunRateErrors.push(...unseenSkuRunRateErrors);
      combined.unseenSkuSeasonalErrors.push(...unseenSkuSeasonalErrors);
      for (const sku of unseenSkuRequest?.predictionSkus ?? []) combined.unseenSkuNames.add(sku);
      combined.coldStartErrors.push(...coldStartErrors);
      combined.coldStartActuals.push(...coldStartActuals);
      combined.coldStartPeerRateErrors.push(...coldStartPeerRateErrors);
      combined.coldStartZeroErrors.push(...coldStartZeroErrors);
      combined.coldStartCatalogErrors.push(...coldStartCatalogErrors);
      combined.coldStartCatalogActuals.push(...coldStartCatalogActuals);
      combined.coldStartCatalogSupportRows += request.coldStartCatalogSupportRows;
      combined.coldStartCatalogCategoryRows += request.coldStartCatalogCategoryRows;
      combined.coldStartCatalogBrandRows += request.coldStartCatalogBrandRows;
      for (const sku of coldStartRequest?.predictionSkus ?? []) combined.coldStartSkuNames.add(sku);
      if (coldStartRequest) combined.coldStartOriginCount += 1;
      combined.runRateErrors.push(...runRateErrors);
      combined.seasonalErrors.push(...seasonalErrors);
      combined.calendarErrors.push(...calendarErrors);
      combined.calendarKnownRows += calendarKnownRows;
      combined.calendarUnknownRows += calendarUnknownRows;
      combined.actuals.push(...actuals);
      request.observations.forEach((row, index) => {
        const current = seriesErrors.get(row.key) ?? {
          store: row.store,
          sku: row.sku,
          origins: new Set<string>(),
          modelErrors: [],
          skuIdentityErrors: [],
          runRateErrors: [],
          seasonalErrors: [],
          calendarErrors: [],
          actuals: [],
        };
        current.origins.add(request.originDate);
        current.modelErrors.push(errors[index]);
        current.skuIdentityErrors.push(skuIdentityErrors[index]);
        current.runRateErrors.push(runRateErrors[index]);
        current.seasonalErrors.push(seasonalErrors[index]);
        if (calendarPredictions) current.calendarErrors.push(calendarErrors[index]);
        current.actuals.push(actuals[index]);
        seriesErrors.set(row.key, current);

        const categoryKey = JSON.stringify([row.store, row.category]);
        const category = categoryErrors.get(categoryKey) ?? {
          store: row.store,
          category: row.category,
          skus: new Set<string>(),
          origins: new Set<string>(),
          modelErrors: [],
          skuIdentityErrors: [],
          runRateErrors: [],
          seasonalErrors: [],
          calendarErrors: [],
          actuals: [],
        };
        category.skus.add(row.sku);
        category.origins.add(request.originDate);
        category.modelErrors.push(errors[index]);
        category.skuIdentityErrors.push(skuIdentityErrors[index]);
        category.runRateErrors.push(runRateErrors[index]);
        category.seasonalErrors.push(seasonalErrors[index]);
        if (calendarPredictions) category.calendarErrors.push(calendarErrors[index]);
        category.actuals.push(actuals[index]);
        categoryErrors.set(categoryKey, category);

        const pattern = patternErrors.get(row.demandPattern) ?? {
          series: new Set<string>(),
          origins: new Set<string>(),
          modelErrors: [],
          skuIdentityErrors: [],
          runRateErrors: [],
          seasonalErrors: [],
          calendarErrors: [],
          actuals: [],
        };
        pattern.series.add(row.key);
        pattern.origins.add(request.originDate);
        pattern.modelErrors.push(errors[index]);
        pattern.skuIdentityErrors.push(skuIdentityErrors[index]);
        pattern.runRateErrors.push(runRateErrors[index]);
        pattern.seasonalErrors.push(seasonalErrors[index]);
        if (calendarPredictions) pattern.calendarErrors.push(calendarErrors[index]);
        pattern.actuals.push(actuals[index]);
        patternErrors.set(row.demandPattern, pattern);
      });
      origins.push({
        originDate: request.originDate,
        actualSeries: new Set(request.observations.map((row) => row.key)).size,
        identityExcludedSeries: request.identityExcludedSeries,
        unseenSkuCount: new Set(unseenSkuRequest?.predictionSkus ?? []).size,
        unseenSkuIdentity: metricFor(unseenSkuErrors, unseenSkuActuals),
        unseenSkuRunRate28: metricFor(unseenSkuRunRateErrors, unseenSkuActuals),
        unseenSkuSeasonalNaive7: metricFor(unseenSkuSeasonalErrors, unseenSkuActuals),
        coldStartSkuCount: new Set(coldStartRequest?.predictionSkus ?? []).size,
        coldStartOrigins: Number(Boolean(coldStartRequest)),
        coldStartModel: metricFor(coldStartErrors, coldStartActuals),
        coldStartPeerRate: metricFor(coldStartPeerRateErrors, coldStartActuals),
        coldStartZero: metricFor(coldStartZeroErrors, coldStartActuals),
        coldStartCatalogModel: metricFor(coldStartCatalogErrors, coldStartCatalogActuals),
        coldStartCatalogSupportRows: request.coldStartCatalogSupportRows,
        coldStartCatalogCategoryRows: request.coldStartCatalogCategoryRows,
        coldStartCatalogBrandRows: request.coldStartCatalogBrandRows,
        model: metricFor(errors, actuals),
        skuIdentityModel: metricFor(skuIdentityErrors, actuals),
        runRate28: metricFor(runRateErrors, actuals),
        seasonalNaive7: metricFor(seasonalErrors, actuals),
        calendarModel: calendarPredictions ? metricFor(calendarErrors, actuals) : null,
        calendarCoverage: calendarRequest ? {
          scoredRows: calendarRequest.prediction_features.length,
          knownRows: calendarKnownRows,
          unknownRows: calendarUnknownRows,
        } : null,
      });
    }
  } finally {
    clearTimeout(totalTimeout);
  }
  const seriesResults = [...seriesErrors.values()]
    .map((series): GlobalSeriesDiagnostic => ({
      store: series.store,
      sku: series.sku,
      eligibleOrigins: series.origins.size,
      windowStatus: series.origins.size >= built.minimumOuterOrigins
        ? "meets-window-minimum"
        : "too-few-windows",
      model: metricFor(series.modelErrors, series.actuals),
      skuIdentityModel: metricFor(series.skuIdentityErrors, series.actuals),
      runRate28: metricFor(series.runRateErrors, series.actuals),
      seasonalNaive7: metricFor(series.seasonalErrors, series.actuals),
      calendarModel: calendarIndex ? metricFor(series.calendarErrors, series.actuals) : null,
    }))
    .sort((left, right) =>
      left.store < right.store ? -1 : left.store > right.store ? 1
        : left.sku < right.sku ? -1 : left.sku > right.sku ? 1 : 0,
    );
  const patternResults = demandPatternOrder.flatMap((patternName) => {
    const pattern = patternErrors.get(patternName);
    if (!pattern) return [];
    return [{
      pattern: patternName,
      seriesCount: pattern.series.size,
      eligibleOrigins: pattern.origins.size,
      windowStatus: pattern.origins.size >= built.minimumOuterOrigins
        ? "meets-window-minimum" as const
        : "too-few-windows" as const,
      model: metricFor(pattern.modelErrors, pattern.actuals),
      skuIdentityModel: metricFor(pattern.skuIdentityErrors, pattern.actuals),
      runRate28: metricFor(pattern.runRateErrors, pattern.actuals),
      seasonalNaive7: metricFor(pattern.seasonalErrors, pattern.actuals),
      calendarModel: calendarIndex
        ? metricFor(pattern.calendarErrors, pattern.actuals)
        : null,
    }];
  });
  const categoryResults = [...categoryErrors.values()]
    .map((category): GlobalCategoryDiagnostic => ({
      store: category.store,
      category: category.category,
      skuCount: category.skus.size,
      eligibleOrigins: category.origins.size,
      windowStatus: category.origins.size >= built.minimumOuterOrigins
        ? "meets-window-minimum"
        : "too-few-windows",
      model: metricFor(category.modelErrors, category.actuals),
      skuIdentityModel: metricFor(category.skuIdentityErrors, category.actuals),
      runRate28: metricFor(category.runRateErrors, category.actuals),
      seasonalNaive7: metricFor(category.seasonalErrors, category.actuals),
      calendarModel: calendarIndex
        ? metricFor(category.calendarErrors, category.actuals)
        : null,
    }))
    .sort((left, right) =>
      left.store < right.store ? -1 : left.store > right.store ? 1
        : left.category < right.category ? -1 : left.category > right.category ? 1 : 0,
    );
  return {
    status: "diagnostic-only",
    horizonDays: built.horizonDays,
    minimumOuterOrigins: built.minimumOuterOrigins,
    totalSeries: built.totalSeries,
    calendarIncluded: calendarIndex !== null,
    calendarCoverage: calendarIndex ? {
      scoredRows: combined.calendarKnownRows + combined.calendarUnknownRows,
      knownRows: combined.calendarKnownRows,
      unknownRows: combined.calendarUnknownRows,
    } : null,
    origins,
    seriesResults,
    categoryResults,
    patternResults,
    aggregate: {
      unseenSkuCount: combined.unseenSkuNames.size,
      model: metricFor(combined.modelErrors, combined.actuals),
      skuIdentityModel: metricFor(combined.skuIdentityErrors, combined.actuals),
      unseenSkuIdentity: combined.unseenSkuErrors.length
        ? metricFor(combined.unseenSkuErrors, combined.unseenSkuActuals)
        : null,
      unseenSkuRunRate28: combined.unseenSkuErrors.length
        ? metricFor(combined.unseenSkuRunRateErrors, combined.unseenSkuActuals)
        : null,
      unseenSkuSeasonalNaive7: combined.unseenSkuErrors.length
        ? metricFor(combined.unseenSkuSeasonalErrors, combined.unseenSkuActuals)
        : null,
      coldStartSkuCount: combined.coldStartSkuNames.size,
      coldStartOrigins: combined.coldStartOriginCount,
      coldStartModel: combined.coldStartErrors.length
        ? metricFor(combined.coldStartErrors, combined.coldStartActuals)
        : null,
      coldStartPeerRate: combined.coldStartErrors.length
        ? metricFor(combined.coldStartPeerRateErrors, combined.coldStartActuals)
        : null,
      coldStartZero: combined.coldStartErrors.length
        ? metricFor(combined.coldStartZeroErrors, combined.coldStartActuals)
        : null,
      coldStartCatalogModel: combined.coldStartCatalogErrors.length
        ? metricFor(combined.coldStartCatalogErrors, combined.coldStartCatalogActuals)
        : null,
      coldStartCatalogSupportRows: combined.coldStartCatalogSupportRows,
      coldStartCatalogCategoryRows: combined.coldStartCatalogCategoryRows,
      coldStartCatalogBrandRows: combined.coldStartCatalogBrandRows,
      runRate28: metricFor(combined.runRateErrors, combined.actuals),
      seasonalNaive7: metricFor(combined.seasonalErrors, combined.actuals),
      calendarModel: calendarIndex ? metricFor(combined.calendarErrors, combined.actuals) : null,
      calendarCoverage: calendarIndex ? {
        scoredRows: combined.calendarKnownRows + combined.calendarUnknownRows,
        knownRows: combined.calendarKnownRows,
        unknownRows: combined.calendarUnknownRows,
      } : null,
    },
  };
}

function withSkuIdentityFeature(request: GlobalForecastRequest): GlobalForecastRequest {
  const skuIds = new Map(
    [...new Set(request.trainingSkus)].sort().map((sku, index) => [sku, index] as const),
  );
  if (request.trainingSkus.length !== request.training_features.length ||
    request.predictionSkus.length !== request.prediction_features.length ||
    request.observations.some((row, index) => row.sku !== request.predictionSkus[index]) ||
    request.predictionSkus.some((sku) => !skuIds.has(sku)))
    throw new Error("Forecast experiment identity rows are invalid.");
  const skuIndex = request.featureNames.length;
  return {
    ...request,
    featureNames: [...request.featureNames, "sku_id"],
    training_features: request.training_features.map((row, index) => [
      ...row,
      skuIds.get(request.trainingSkus[index])!,
    ]),
    prediction_features: request.prediction_features.map((row, index) => [
      ...row,
      skuIds.get(request.predictionSkus[index])!,
    ]),
    categorical_feature_indices: [...request.categorical_feature_indices, skuIndex],
  };
}
