export const demoStores = ["Riverbend", "Westgate", "Old Strathcona"] as const;
export type Store = string;
export type ReportKind =
  | "reorder"
  | "reference"
  | "current"
  | "future"
  | "history"
  | "calendar"
  | "assortment"
  | "inbound";
export const MAX_REPORT_RECORDS = 250_000;
// Large history imports use streamed CSV/TSV or staged single-sheet XLSX paths.
// Other report kinds and materialized spreadsheet parsing retain the standard cap.
export const MAX_HISTORY_REPORT_RECORDS = 1_500_000;
export const MAX_TEXT_REPORT_BYTES = 150_000_000;
export const MAX_OTHER_REPORT_BYTES = 5_000_000;
export const MAX_REPORT_BUNDLE_BYTES = 160_000_000;
export const reportKinds: ReportKind[] = [
  "reorder",
  "reference",
  "current",
  "future",
  "history",
  "calendar",
  "assortment",
  "inbound",
];
export const requiredReportKinds: ReportKind[] = [
  "reorder",
  "reference",
  "current",
  "future",
];
export interface FileInspection {
  index: number;
  sheetIndex?: number;
  sheetName?: string;
  name: string;
  kind: ReportKind | null;
  candidates: ReportKind[];
  status: "valid" | "invalid" | "ambiguous" | "mapping-needed";
  ocr: boolean;
  rows: number;
  reason: string;
  error: string | null;
  warnings: string[];
  headerRow?: number;
  headerCandidates?: { row: number; headers: string[] }[];
  mappingFingerprint?: string;
}
export interface MappingProfile {
  schemaVersion: 1;
  id: string;
  name: string;
  kind: ReportKind;
  fingerprint: string;
  headerRow: number;
  columns: Record<string, number>;
  units: "canonical-sellable-units-and-cad-per-sellable-unit" | "store-scoped-event-calendar-dates" | "store-scoped-assortment-snapshots" | "store-scoped-inbound-receipts";
  reviewedAt: string;
}
export interface BundleInspection {
  files: FileInspection[];
  missing: ReportKind[];
  canImport: boolean;
}
export type Action = "buy" | "transfer" | "wait" | "no-action";
export interface Stock {
  sku: string;
  name: string;
  category: string;
  store: Store;
  onHand: number | null;
  inTransit: number | null;
  sales14: number | null;
  sales90: number | null;
  casePack: number | null;
  moq: number | null;
  increment: number | null;
  asOf: string;
}
export interface Price {
  sku: string;
  price: number;
  promo: number | null;
  start: string | null;
  end: string | null;
  asOf: string;
}
export interface DemandObservation {
  sku: string;
  name: string;
  category: string;
  store: Store;
  date: string;
  unitsSold: number;
  stockout: boolean | null;
  promotion: boolean | null;
}

export interface ForecastDateContext {
  trainingDates: readonly string[];
  forecastStartDate: string;
}
/** One row in a reviewed, store-scoped calendar snapshot. Blank event fields
 * declare complete coverage with no event in that interval. */
export interface EventCalendarRow {
  store: Store;
  availableFrom: string;
  coverageComplete: boolean;
  coveredStart: string;
  coveredEnd: string;
  eventDate: string | null;
  eventType: string | null;
}
/** A point-in-time store catalog snapshot. Missing SKUs are known absent only
 * when coverageComplete is true for that store and snapshot date. */
export interface AssortmentSnapshotRow {
  store: Store;
  sku: string;
  snapshotDate: string;
  coverageComplete: boolean;
  name: string | null;
  category: string | null;
  brand: string | null;
  packageSize: string | null;
  casePack: number | null;
}
/** One explicitly dated unreceived purchase-order line. */
export interface InboundReceipt {
  store: Store;
  sku: string;
  receiptRef: string;
  expectedDate: string;
  units: number;
  sourceId: string;
  sourceRow: number;
}
export const forecastCandidates = [
  "run-rate-28",
  "seasonal-naive",
  "SBA-0.05",
  "SBA",
  "SBA-0.2",
  "TSB-a05-b05",
  "TSB-a05-b10",
  "TSB-a05-b20",
  "TSB-a10-b05",
  "TSB",
  "TSB-a10-b20",
  "TSB-a20-b05",
  "TSB-a20-b10",
  "TSB-a20-b20",
  "weekday-TSB-a05-b05",
  "weekday-TSB-a10-b10",
  "weekday-TSB-a20-b20",
  "ETS-damped-a10-b05-g05-p80",
  "ETS-damped-a20-b10-g10-p90",
  "ETS-damped-a40-b20-g20-p95",
  "family-blend",
  "ADIDA",
  "IMAPA-K56",
] as const;
export type ForecastCandidate = (typeof forecastCandidates)[number];
export const diagnosticForecastCandidates: readonly ForecastCandidate[] = [
  "ETS-damped-a10-b05-g05-p80",
  "ETS-damped-a20-b10-g10-p90",
  "ETS-damped-a40-b20-g20-p95",
  "ADIDA",
];
// The fixed ETS family also enters the nested order selector. ADIDA remains a
// comparative diagnostic until it passes the same outer order gate.
export const diagnosticOnlyForecastCandidates: readonly ForecastCandidate[] = [
  "ADIDA",
];
export const productionForecastCandidates = forecastCandidates.filter(
  (model) => !diagnosticOnlyForecastCandidates.includes(model),
);
export interface BacktestScore {
  model: ForecastCandidate;
  origins: number;
  daysScored: number;
  mae: number | null;
  rmse: number | null;
  bias: number | null;
  horizonMae: number | null;
  horizonRmse: number | null;
  horizonBias: number | null;
  status: "scored" | "too-few-origins" | "not-enough-events";
}
export interface SelectionEvaluation {
  origins: number;
  minimumOrigins: number;
  daysScored: number;
  horizonMae: number | null;
  horizonRmse: number | null;
  horizonBias: number | null;
  runRateHorizonMae: number | null;
  seasonalNaiveHorizonMae: number | null;
  status: "scored" | "too-few-origins";
}
export interface DiagnosticFamilyEvaluation {
  origins: number;
  minimumOrigins: number;
  daysScored: number;
  horizonMae: number | null;
  horizonBias: number | null;
  runRateHorizonMae: number | null;
  seasonalNaiveHorizonMae: number | null;
  selectedModels: Array<{ model: ForecastCandidate; origins: number }>;
  selectionsByOrigin: Array<{ originDate: string; model: ForecastCandidate }>;
  status: "scored" | "too-few-origins" | "no-eligible-model";
}
export interface FinalModelSelection {
  model: ForecastCandidate | null;
  seasonalPeriodDays: 7 | 365 | null;
  origins: number;
  horizonMae: number | null;
  horizonBias: number | null;
  status: "selected" | "no-eligible-model";
}
export interface BacktestResult {
  store: string;
  sku: string;
  horizonDays: number;
  seasonalPeriodDays: number;
  seasonalPeriodMode: "fixed" | "auto";
  status: "scored" | "insufficient-clean-history" | "insufficient-origins";
  firstDate: string;
  lastDate: string;
  calendarDays: number;
  missingDays: number;
  unknownFlagDays: number;
  stockoutDays: number;
  promotionDays: number;
  eligibleOrigins: number;
  minimumOrigins: number;
  scores: BacktestScore[];
  modelSelection: FinalModelSelection;
  selectionEvaluation: SelectionEvaluation;
  etsFamilyEvaluation: DiagnosticFamilyEvaluation;
  orderQuantity: null;
}
export interface ForecastOrderPlan {
  store: string;
  sku: string;
  status: "ready" | "withheld";
  model: ForecastCandidate | null;
  seasonalPeriodDays: 7 | 365 | null;
  origins: number;
  forecastUnits: number | null;
  horizonDays: number;
  onHand: number | null;
  inTransit: number | null;
  shortageUnits: number | null;
  preOrderArrivalShortageUnits: number | null;
  cases: number | null;
  casePack: number | null;
  moq: number | null;
  increment: number | null;
  withheldReason: string | null;
  mae: number | null;
  bias: number | null;
  demandRiskScenario: ForecastDemandRiskScenario;
  calendarEventScenario: ForecastCalendarEventScenario;
}
export interface ForecastDemandRiskScenario {
  status: "ready" | "withheld";
  method: "empirical-p80-horizon-residual";
  targetPercentile: 80;
  velocityTier: "low" | "medium" | "high" | null;
  marginUnits: number | null;
  calibrationOrigins: number;
  calibrationWindows: number;
  holdoutOrigins: number;
  holdoutCapture: number | null;
  forecastUnits: number | null;
  preOrderArrivalShortageUnits: number | null;
  shortageUnits: number | null;
  cases: number | null;
  reason: string | null;
}
export interface ForecastCalendarEventScenario {
  status: "ready" | "withheld";
  method: "prequential-store-event-residual";
  eventTypes: string[];
  eventDays: number;
  calibrationRows: number;
  calibrationOrigins: number;
  holdoutRows: number;
  holdoutOrigins: number;
  forecastUnits: number | null;
  addedDemandUnits: number | null;
  preOrderArrivalShortageUnits: number | null;
  shortageUnits: number | null;
  cases: number | null;
  reason: string | null;
}
export interface ForecastBacktestResponse {
  store: string;
  horizonDays: number;
  seasonalPeriodDays: 7 | 365 | null;
  seasonalPeriodMode: "fixed" | "auto";
  totalSeries: number;
  shownSeries: number;
  truncated: boolean;
  results: BacktestResult[];
  orderPlans: ForecastOrderPlan[];
  historyCoverage: ForecastHistoryCoverage;
  residualProfile: ForecastResidualProfile;
  promotionProfile: PromotionHistoryProfile;
}
export interface ForecastHistoryCoverageRow {
  sku: string;
  name: string;
  category: string;
  onHand: number | null;
  inTransit: number | null;
  inventoryAsOf: string | null;
  inventoryRowCount: number;
  inventoryStatus: "single-row" | "multiple-rows";
  status: "no-recorded-sales-history";
}
export interface ForecastHistoryCoverage {
  inventorySkuCount: number;
  historySkuCount: number;
  noHistorySkuCount: number;
  shownNoHistorySkuCount: number;
  rowsTruncated: boolean;
  noHistoryRows: ForecastHistoryCoverageRow[];
}
export interface ForecastResidualProfileRow {
  tier: "low" | "medium" | "high";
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
export interface PrequentialUpperBoundRow {
  model: ForecastCandidate;
  seasonalPeriodDays: 7 | 365;
  tier: "low" | "medium" | "high";
  leadDay: number;
  targetCapture: number;
  calibrationOriginsMin: number;
  calibrationOriginsMean: number | null;
  calibrationRowsMean: number | null;
  candidateTestOrigins: number;
  scoredTestOrigins: number;
  testRows: number;
  observedCapture: number | null;
  meanUpperDemand: number | null;
  perSkuCount: number;
  perSkuCaptureP10: number | null;
  perSkuCaptureP50: number | null;
  perSkuCaptureP90: number | null;
  status: "scored" | "too-few-calibration-origins" | "too-few-test-origins";
}
export interface PrequentialHorizonBoundRow {
  model: ForecastCandidate;
  seasonalPeriodDays: 7 | 365;
  tier: "low" | "medium" | "high";
  horizonDays: number;
  targetCapture: number;
  incompleteWindows: number;
  calibrationOriginsMin: number;
  calibrationOriginsMean: number | null;
  candidateTestOrigins: number;
  scoredTestOrigins: number;
  testWindows: number;
  observedCapture: number | null;
  meanUpperDemand: number | null;
  perSkuCount: number;
  perSkuCaptureP10: number | null;
  perSkuCaptureP50: number | null;
  perSkuCaptureP90: number | null;
  status: "scored" | "too-few-calibration-origins" | "too-few-test-origins";
}
export interface ForecastResidualProfile {
  status:
    | "scored"
    | "no-scored-residuals"
    | "no-matching-training-history"
    | "limits-exceeded";
  matchedResidualRows: number;
  unmatchedResidualRows: number;
  minimumQuantileSamples: number;
  rows: ForecastResidualProfileRow[];
  upperBoundRows: PrequentialUpperBoundRow[];
  horizonUpperBoundRows: PrequentialHorizonBoundRow[];
  minimumCalibrationOrigins: number;
  minimumTestOrigins: number;
}
export interface PromotionErrorMetrics {
  maePerDay: number;
  biasPerDay: number;
}
export type PromotionEventExclusionReason =
  | "censored-campaign-boundary"
  | "unclean-campaign-days"
  | "insufficient-clean-prehistory";
export interface PromotionSeriesDiagnostic {
  store: string;
  sku: string;
  historyDays: number;
  promotionDays: number;
  candidateEvents: number;
  completeEvents: number;
  eligibleEvents: number;
  excludedEvents: number;
  excludedByReason: Record<PromotionEventExclusionReason, number>;
  scoredEventDays: number;
  meanPreEventUnitsPerDay: number | null;
  noUplift: PromotionErrorMetrics | null;
  genericUplift: PromotionErrorMetrics | null;
  genericUpliftFactor: number;
  maeDifference: number | null;
  status:
    | "no-promotion-days"
    | "no-complete-events"
    | "no-scoreable-events"
    | "scored";
}
export interface PromotionHistoryProfile {
  status:
    | "no-promotion-days"
    | "no-complete-events"
    | "no-scoreable-events"
    | "scored";
  upliftFactor: number;
  historyDays: number;
  totalSeries: number;
  shownSeries: number;
  rowsTruncated: boolean;
  promotionDays: number;
  seriesWithPromotion: number;
  candidateEvents: number;
  completeEvents: number;
  eligibleEvents: number;
  excludedEvents: number;
  scoredEventDays: number;
  meanPreEventUnitsPerDay: number | null;
  noUplift: PromotionErrorMetrics | null;
  genericUplift: PromotionErrorMetrics | null;
  maeDifference: number | null;
  excludedByReason: Record<PromotionEventExclusionReason, number>;
  rows: PromotionSeriesDiagnostic[];
}
export interface GlobalForecastMetrics {
  rows: number;
  mae: number | null;
  wape: number | null;
  biasPercent: number | null;
}
export interface GlobalSeriesDiagnostic {
  store: string;
  sku: string;
  eligibleOrigins: number;
  windowStatus: "meets-window-minimum" | "too-few-windows";
  model: GlobalForecastMetrics;
  skuIdentityModel: GlobalForecastMetrics;
  runRate28: GlobalForecastMetrics;
  seasonalNaive7: GlobalForecastMetrics;
  calendarModel: GlobalForecastMetrics | null;
}
export type GlobalDemandPattern =
  | "smooth"
  | "erratic"
  | "intermittent"
  | "lumpy"
  | "zero-demand"
  | "unclassified";
export interface GlobalDemandPatternDiagnostic {
  pattern: GlobalDemandPattern;
  seriesCount: number;
  eligibleOrigins: number;
  windowStatus: "meets-window-minimum" | "too-few-windows";
  model: GlobalForecastMetrics;
  skuIdentityModel: GlobalForecastMetrics;
  runRate28: GlobalForecastMetrics;
  seasonalNaive7: GlobalForecastMetrics;
  calendarModel: GlobalForecastMetrics | null;
}
export interface GlobalCategoryDiagnostic {
  store: string;
  category: string;
  skuCount: number;
  eligibleOrigins: number;
  windowStatus: "meets-window-minimum" | "too-few-windows";
  model: GlobalForecastMetrics;
  skuIdentityModel: GlobalForecastMetrics;
  runRate28: GlobalForecastMetrics;
  seasonalNaive7: GlobalForecastMetrics;
  calendarModel: GlobalForecastMetrics | null;
}
export interface GlobalForecastBacktestResponse {
  status:
    | "diagnostic-only"
    | "insufficient-clean-history"
    | "insufficient-origins"
    | "limits-exceeded";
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
    runRate28: GlobalForecastMetrics;
    seasonalNaive7: GlobalForecastMetrics;
    calendarModel: GlobalForecastMetrics | null;
    calendarCoverage: { scoredRows: number; knownRows: number; unknownRows: number } | null;
  } | null;
}
export interface CalendarPlaceboBacktestResponse {
  status:
    | "diagnostic-only"
    | "insufficient-clean-history"
    | "insufficient-origins"
    | "limits-exceeded"
    | "unsupported";
  reason:
    | "insufficient-calendar-events"
    | "insufficient-within-stratum-dates"
    | "insufficient-unique-shuffles"
    | "resource-limit"
    | "zero-actual-window"
    | null;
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
export interface CalendarPlaceboJob {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  completedFits: number;
  totalFits: number;
  currentOrigin: string | null;
  currentVariant: "baseline" | "calendar" | "placebo" | null;
  currentPermutation: number | null;
  result: CalendarPlaceboBacktestResponse | null;
  error: string | null;
}
export interface Source {
  /** Stable within the imported dataset and shared by history row provenance. */
  id?: string;
  name: string;
  kind: ReportKind;
  rows: number;
  uploadedAt: string;
}
export interface Dataset {
  id: string;
  synthetic: boolean;
  stocks: Stock[];
  current: Price[];
  future: Price[];
  history: DemandObservation[];
  calendar?: EventCalendarRow[];
  assortment?: AssortmentSnapshotRow[];
  inboundReceipts?: InboundReceipt[];
  sources: Source[];
  warnings: string[];
}
export interface Settings {
  coverage: number;
  lead: number;
  safety: number;
  recentWeight: number;
  uplift: number;
  maxAge: number;
}
export const defaults: Settings = {
  coverage: 14,
  lead: 7,
  safety: 7,
  recentWeight: 0.65,
  uplift: 1.25,
  maxAge: 7,
};
export interface Donor {
  store: Store;
  onHand: number | null;
  sales14: number | null;
  reserve: number | null;
  available: number | null;
  cases: number | null;
  reason: string;
}
export interface Evidence {
  id: string;
  sku: string;
  store: Store;
  list: "regular" | "lto";
  name: string;
  category: string;
  stock: Stock;
  daily: number | null;
  target: number | null;
  shortage: number | null;
  cases: number | null;
  action: Action;
  cost: number | null;
  price: number | null;
  savings: number | null;
  promotion: string;
  start: string | null;
  end: string | null;
  donors: Donor[];
  reasons: string[];
  steps: string[];
  blocked: boolean;
}
export interface Decision {
  action: Action;
  cases: number;
  donor: string;
  note: string;
  updatedAt: string;
}
export interface AgentAnswer {
  summary: string;
  recommendations: {
    evidenceId: string;
    sku: string;
    cases: number | null;
    action: Action;
    explanation: string;
  }[];
  caveats: string[];
}
export interface AgentResult {
  canonicalAnswer?: AgentAnswer;
  mode: "live" | "offline";
  answer: AgentAnswer;
  toolCalls: string[];
  threadId: string | null;
  validated: boolean;
}
export interface DiagnosticJob {
  id: string;
  status:
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "disabled"
    | "not-needed"
    | "cancelled";
  store: Store;
  list: "regular" | "lto";
  issueCount: number;
  attempt: number;
  toolCalls: string[];
  result: AgentResult | null;
  error: string | null;
}
export const MAX_HISTORY_XLSX_BYTES = 150_000_000;
