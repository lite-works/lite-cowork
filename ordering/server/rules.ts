import { createHash } from "node:crypto";
import {
  type BacktestResult,
  type BacktestScore,
  type DemandObservation,
  type Dataset,
  type Evidence,
  type ForecastCandidate,
  type ForecastDateContext,
  type ForecastDemandRiskScenario,
  type ForecastOrderPlan,
  type InboundReceipt,
  type Stock,
  type Store,
  type Settings,
  defaults,
  diagnosticForecastCandidates,
  productionForecastCandidates,
} from "../src/domain.js";
import { projectInboundSupply } from "./inbound-projection.js";
import type { CurrentHorizonDemandMargin } from "./residual-profile.js";
import type { CalendarEventLookup } from "./global-forecast.js";
import type { CalendarEventScenarioProfile } from "./calendar-event-scenario.js";
import {
  forecastDampedAdditiveSeasonalEts,
  type EtsParams,
} from "./ets-diagnostic.js";
export function dayDiff(a: string, b: string) {
  return Math.floor((Date.parse(a) - Date.parse(b)) / 86400000);
}
function roundCases(
  units: number,
  pack: number,
  moq: number,
  increment: number,
) {
  return units <= 0
    ? 0
    : Math.ceil(Math.max(units / pack, moq) / increment) * increment;
}

const forecastRunRateWindow = 28;
const imapaMaximumAggregationLevel = 56;
const minimumWeekdayTsbTrainingDays = 56;
const minimumWeekdayTsbEvents = 8;
const weekdayTsbPriorWeeks = 14;
const weekdayTsbBounds = { lower: 0.5, upper: 1.5 };
const dayMilliseconds = 86_400_000;

function checkedDate(value: string): number {
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value)
    throw new Error("Forecast calendar dates must be valid ISO calendar days.");
  return timestamp;
}

function dateAfter(value: string, days: number): string {
  return new Date(checkedDate(value) + days * dayMilliseconds).toISOString().slice(0, 10);
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function annualSeasonalNaive(
  values: number[],
  horizonDays: number,
  calendar: ForecastDateContext,
): number[] {
  if (calendar.trainingDates.length !== values.length)
    throw new Error("Forecast calendar dates must match training demand values.");
  for (let index = 0; index < calendar.trainingDates.length; index += 1) {
    const timestamp = checkedDate(calendar.trainingDates[index]);
    if (index > 0 && timestamp - checkedDate(calendar.trainingDates[index - 1]) !== dayMilliseconds)
      throw new Error("Forecast calendar training dates must be contiguous.");
  }
  checkedDate(calendar.forecastStartDate);
  if (calendar.forecastStartDate !== dateAfter(calendar.trainingDates.at(-1)!, 1))
    throw new Error("Annual calendar forecast must begin the day after training history.");
  const indexByDate = new Map(calendar.trainingDates.map((date, index) => [date, index]));
  return Array.from({ length: horizonDays }, (_, step) => {
    const targetDate = dateAfter(calendar.forecastStartDate, step);
    const targetYear = Number(targetDate.slice(0, 4));
    const priorYear = targetYear - 1;
    const monthDay = targetDate.slice(5);
    if (monthDay === "02-29" && !isLeapYear(priorYear)) {
      const before = indexByDate.get(`${priorYear}-02-28`);
      const after = indexByDate.get(`${priorYear}-03-01`);
      if (before === undefined || after === undefined)
        throw new Error("Annual calendar forecast is missing adjacent prior-year leap-day history.");
      return (values[before] + values[after]) / 2;
    }
    const priorDate = `${priorYear}-${monthDay}`;
    const priorIndex = indexByDate.get(priorDate);
    if (priorIndex === undefined)
      throw new Error("Annual calendar forecast is missing the prior-year matching date.");
    return values[priorIndex];
  });
}
const sbaAlphas: Partial<Record<ForecastCandidate, number>> = {
  "SBA-0.05": 0.05,
  SBA: 0.1,
  "SBA-0.2": 0.2,
};
const tsbParameters: Partial<
  Record<ForecastCandidate, { alpha: number; beta: number }>
> = {
  "TSB-a05-b05": { alpha: 0.05, beta: 0.05 },
  "TSB-a05-b10": { alpha: 0.05, beta: 0.1 },
  "TSB-a05-b20": { alpha: 0.05, beta: 0.2 },
  "TSB-a10-b05": { alpha: 0.1, beta: 0.05 },
  TSB: { alpha: 0.1, beta: 0.1 },
  "TSB-a10-b20": { alpha: 0.1, beta: 0.2 },
  "TSB-a20-b05": { alpha: 0.2, beta: 0.05 },
  "TSB-a20-b10": { alpha: 0.2, beta: 0.1 },
  "TSB-a20-b20": { alpha: 0.2, beta: 0.2 },
};
const weekdayTsbParameters: Partial<
  Record<ForecastCandidate, { alpha: number; beta: number }>
> = {
  "weekday-TSB-a05-b05": { alpha: 0.05, beta: 0.05 },
  "weekday-TSB-a10-b10": { alpha: 0.1, beta: 0.1 },
  "weekday-TSB-a20-b20": { alpha: 0.2, beta: 0.2 },
};
const etsDiagnosticParameters: Partial<Record<ForecastCandidate, EtsParams>> = {
  "ETS-damped-a10-b05-g05-p80": {
    alpha: 0.1,
    beta: 0.05,
    gamma: 0.05,
    phi: 0.8,
  },
  "ETS-damped-a20-b10-g10-p90": {
    alpha: 0.2,
    beta: 0.1,
    gamma: 0.1,
    phi: 0.9,
  },
  "ETS-damped-a40-b20-g20-p95": {
    alpha: 0.4,
    beta: 0.2,
    gamma: 0.2,
    phi: 0.95,
  },
};
function sbaDailyRate(values: number[], alpha: number) {
  let firstIndex = -1;
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] > 0) {
      firstIndex = i;
      break;
    }
  }
  if (firstIndex < 0) return null;
  let sizeEstimate = values[firstIndex];
  let intervalEstimate = firstIndex + 1;
  let lastDemandIndex = firstIndex;
  let events = 1;
  for (let i = firstIndex + 1; i < values.length; i += 1) {
    if (values[i] <= 0) continue;
    const interval = i - lastDemandIndex;
    sizeEstimate =
      alpha * values[i] + (1 - alpha) * sizeEstimate;
    intervalEstimate =
      alpha * interval +
      (1 - alpha) * intervalEstimate;
    lastDemandIndex = i;
    events += 1;
  }
  if (events < 3 || intervalEstimate <= 0) return null;
  return (1 - alpha / 2) * (sizeEstimate / intervalEstimate);
}

function tsbDailyRate(values: number[], alpha: number, beta: number) {
  const firstIndex = values.findIndex((value) => value > 0);
  if (firstIndex < 0) return 0;
  let demandSize = values[firstIndex];
  let occurrenceProbability = 1 / (firstIndex + 1);
  for (let i = firstIndex + 1; i < values.length; i += 1) {
    const occurred = values[i] > 0;
    occurrenceProbability =
      beta * Number(occurred) +
      (1 - beta) * occurrenceProbability;
    if (occurred)
      demandSize =
        alpha * values[i] +
        (1 - alpha) * demandSize;
  }
  return occurrenceProbability * demandSize;
}

function optimizedSesLevel(values: number[]): number {
  if (values.length === 0) throw new Error("IMAPA aggregation produced no complete bins.");
  if (values.length === 1) return values[0];
  const evaluate = (alpha: number) => {
    let level = values[0];
    let squaredError = 0;
    for (let index = 1; index < values.length; index += 1) {
      const error = values[index] - level;
      squaredError += error * error;
      level += alpha * error;
    }
    return { alpha, level, squaredError };
  };
  // Bounded golden-section search for the SES smoothing parameter. A fixed
  // iteration count keeps the candidate deterministic and workload-bounded.
  let left = 0.1;
  let right = 0.3;
  const ratio = (Math.sqrt(5) - 1) / 2;
  let leftProbe = right - ratio * (right - left);
  let rightProbe = left + ratio * (right - left);
  let leftResult = evaluate(leftProbe);
  let rightResult = evaluate(rightProbe);
  for (let iteration = 0; iteration < 24; iteration += 1) {
    if (leftResult.squaredError <= rightResult.squaredError) {
      right = rightProbe;
      rightProbe = leftProbe;
      rightResult = leftResult;
      leftProbe = right - ratio * (right - left);
      leftResult = evaluate(leftProbe);
    } else {
      left = leftProbe;
      leftProbe = rightProbe;
      leftResult = rightResult;
      rightProbe = left + ratio * (right - left);
      rightResult = evaluate(rightProbe);
    }
  }
  const finalLeft = evaluate(left);
  const finalRight = evaluate(right);
  return [leftResult, rightResult, finalLeft, finalRight]
    .sort((a, b) => a.squaredError - b.squaredError || a.alpha - b.alpha)[0].level;
}

function imapaDailyRate(values: number[]): number {
  const intervals: number[] = [];
  let previousDemandIndex = -1;
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] <= 0) continue;
    intervals.push(index - previousDemandIndex);
    previousDemandIndex = index;
  }
  if (!intervals.length) return 0;
  const meanInterval = intervals.reduce((sum, interval) => sum + interval, 0) / intervals.length;
  const maximumLevel = Math.min(
    imapaMaximumAggregationLevel,
    Math.max(1, Math.round(meanInterval)),
  );
  let forecastTotal = 0;
  for (let aggregationLevel = 1; aggregationLevel <= maximumLevel; aggregationLevel += 1) {
    // Drop the oldest remainder so every bin ends on the newest observed day.
    const firstComplete = values.length % aggregationLevel;
    const binCount = Math.floor(values.length / aggregationLevel);
    let sesLevel = 0;
    if (binCount === 1) {
      for (let index = firstComplete; index < values.length; index += 1)
        sesLevel += values[index];
    } else {
      const bins = new Array<number>(binCount).fill(0);
      for (let index = 0; index < binCount * aggregationLevel; index += 1)
        bins[Math.floor(index / aggregationLevel)] += values[firstComplete + index];
      sesLevel = optimizedSesLevel(bins);
    }
    forecastTotal += sesLevel / aggregationLevel;
  }
  return forecastTotal / maximumLevel;
}

function weekdayTsbForecast(
  values: number[],
  horizonDays: number,
  alpha: number,
  beta: number,
) {
  if (values.length < minimumWeekdayTsbTrainingDays)
    throw new Error("Weekday TSB needs 56 complete training days.");
  if (values.filter((value) => value > 0).length < minimumWeekdayTsbEvents)
    throw new Error("Weekday TSB needs at least eight demand events.");

  const globalRate = tsbDailyRate(values, alpha, beta);
  const weekdayRates = Array.from({ length: 7 }, (_, weekday) => {
    const weekdayValues = values.filter((_, index) => index % 7 === weekday);
    const weekdayRate = tsbDailyRate(weekdayValues, alpha, beta);
    const shrinkageWeight =
      weekdayValues.length / (weekdayValues.length + weekdayTsbPriorWeeks);
    const shrunkRate =
      globalRate + shrinkageWeight * (weekdayRate - globalRate);
    return Math.max(
      globalRate * weekdayTsbBounds.lower,
      Math.min(globalRate * weekdayTsbBounds.upper, shrunkRate),
    );
  });
  return Array.from(
    { length: horizonDays },
    (_, step) => weekdayRates[(values.length + step) % 7],
  );
}

/** Pure deterministic daily candidate forecast shared by backtests and order planning. */
export function forecastDailyValues(
  values: number[],
  model: ForecastCandidate,
  horizonDays: number,
  seasonalPeriodDays: number,
  calendar?: ForecastDateContext,
): number[] {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 120)
    throw new Error("Forecast horizon must be an integer from 1 to 120 days.");
  if (!values.length || values.some((value) => !Number.isFinite(value) || value < 0))
    throw new Error("Forecast training demand must be non-negative daily values.");
  if (![7, 365].includes(seasonalPeriodDays))
    throw new Error("Seasonal period must be 7 or 365 days.");
  if (model === "run-rate-28") {
    const window = values.slice(-forecastRunRateWindow);
    if (window.length < forecastRunRateWindow)
      throw new Error("Run-rate needs 28 complete training days.");
    const rate = window.reduce((sum, value) => sum + value, 0) / window.length;
    return Array.from({ length: horizonDays }, () => rate);
  }
  if (model === "seasonal-naive") {
    if (values.length < seasonalPeriodDays * 2)
      throw new Error("Seasonal-naive needs two complete seasonal cycles.");
    if (seasonalPeriodDays === 365 && calendar)
      return annualSeasonalNaive(values, horizonDays, calendar);
    return Array.from(
      { length: horizonDays },
      (_, step) => values[values.length - seasonalPeriodDays + (step % seasonalPeriodDays)],
    );
  }
  if (model === "family-blend") {
    const constituents = ["run-rate-28", "seasonal-naive", "TSB"] as const;
    const eligibleConstituents = constituents.filter((constituent) =>
      constituent === "run-rate-28"
        ? values.length >= forecastRunRateWindow
        : constituent === "seasonal-naive"
          ? values.length >= seasonalPeriodDays * 2
          : true,
    );
    if (eligibleConstituents.length < 2)
      throw new Error("Family blend needs at least two eligible model families.");
    const eligibleForecasts = eligibleConstituents.map((constituent) =>
      forecastDailyValues(values, constituent, horizonDays, seasonalPeriodDays, calendar),
    );
    if (
      eligibleForecasts.some(
        (forecast) =>
          forecast.length !== horizonDays ||
          forecast.some((value) => !Number.isFinite(value) || value < 0),
      )
    )
      throw new Error("Family blend produced an invalid constituent forecast.");
    return Array.from({ length: horizonDays }, (_, day) =>
      eligibleForecasts.reduce((sum, forecast) => sum + forecast[day], 0) /
        eligibleForecasts.length,
    );
  }
  if (model === "ADIDA") {
    const events = values.filter((value) => value > 0).length;
    const aggregationDays = events === 0
      ? 1
      : Math.max(1, Math.min(28, values.length, Math.round(values.length / events)));
    const completeBins = Math.floor(values.length / aggregationDays);
    if (completeBins < 2)
      throw new Error("ADIDA needs at least two complete aggregated periods.");
    const firstCompleteIndex = values.length - completeBins * aggregationDays;
    const bins = Array.from({ length: completeBins }, (_, bin) =>
      values
        .slice(
          firstCompleteIndex + bin * aggregationDays,
          firstCompleteIndex + (bin + 1) * aggregationDays,
        )
        .reduce((sum, value) => sum + value, 0),
    );
    let level = bins[0];
    for (const aggregate of bins.slice(1))
      level = 0.1 * aggregate + 0.9 * level;
    return Array.from({ length: horizonDays }, () => level / aggregationDays);
  }
  if (model === "IMAPA-K56") {
    const rate = imapaDailyRate(values);
    return Array.from({ length: horizonDays }, () => rate);
  }
  const etsParams = etsDiagnosticParameters[model];
  if (etsParams)
    return forecastDampedAdditiveSeasonalEts(
      values,
      horizonDays,
      seasonalPeriodDays,
      etsParams,
      calendar,
    );
  const weekdayParams = weekdayTsbParameters[model];
  if (weekdayParams)
    return weekdayTsbForecast(
      values,
      horizonDays,
      weekdayParams.alpha,
      weekdayParams.beta,
    );
  const sbaAlpha = sbaAlphas[model];
  const tsbParams = tsbParameters[model];
  const rate = sbaAlpha !== undefined
    ? sbaDailyRate(values, sbaAlpha)
    : tsbParams
      ? tsbDailyRate(values, tsbParams.alpha, tsbParams.beta)
      : null;
  if (rate === null) throw new Error("SBA needs at least three demand events.");
  return Array.from({ length: horizonDays }, () => rate);
}

/** Pick only from an explicitly allowed family on identical eligible folds. */
export function selectForecastModelFromCandidates(
  scores: BacktestScore[],
  eligibleOrigins: number,
  candidates: readonly ForecastCandidate[],
) {
  const allowed = new Set<ForecastCandidate>(candidates);
  return (
    scores
      .filter(
        (score) =>
          allowed.has(score.model) &&
          score.status === "scored" &&
          score.origins === eligibleOrigins &&
          score.origins >= 3 &&
          score.horizonMae !== null &&
          score.horizonBias !== null &&
          Number.isFinite(score.horizonMae) &&
          Number.isFinite(score.horizonBias) &&
          Math.abs(score.horizonBias) <= 0.25 * score.horizonMae,
      )
      .sort((a, b) => {
        const error = a.horizonMae! - b.horizonMae!;
        return (
          error ||
          candidates.indexOf(a.model) - candidates.indexOf(b.model)
        );
      })[0] ?? null
  );
}

/** Production orders remain selected only from the production candidate list. */
export function selectForecastModel(
  scores: BacktestScore[],
  eligibleOrigins: number,
) {
  return selectForecastModelFromCandidates(
    scores,
    eligibleOrigins,
    productionForecastCandidates,
  );
}

/** Separate selector used only to evaluate a nested ETS-family diagnostic. */
export function selectEtsDiagnosticModel(
  scores: BacktestScore[],
  eligibleOrigins: number,
) {
  return selectForecastModelFromCandidates(
    scores,
    eligibleOrigins,
    diagnosticForecastCandidates.filter((model) => model.startsWith("ETS-damped")),
  );
}

function cleanDailyHistory(observations: DemandObservation[]) {
  if (!observations.length) return null;
  const sorted = [...observations].sort((a, b) => a.date.localeCompare(b.date));
  const values: number[] = [];
  let previous = Number.NaN;
  for (const row of sorted) {
    const date = Date.parse(`${row.date}T00:00:00.000Z`);
    if (
      !Number.isFinite(date) ||
      new Date(date).toISOString().slice(0, 10) !== row.date ||
      !Number.isFinite(row.unitsSold) ||
      row.unitsSold < 0 ||
      row.stockout !== false ||
      row.promotion !== false ||
      (Number.isFinite(previous) && date - previous !== 86_400_000)
    )
      return null;
    values.push(row.unitsSold);
    previous = date;
  }
  return values;
}

/** Converts a validated backtest winner into a reviewable, case-rounded proposal. */
export function forecastOrderPlan(
  observations: DemandObservation[],
  inventoryRows: Stock[],
  backtest: BacktestResult,
  settings: Settings,
  today = new Date().toISOString().slice(0, 10),
  inboundReceipts: InboundReceipt[] = [],
  demandMargin: CurrentHorizonDemandMargin | null = null,
  calendarScenarioContext: {
    profile: CalendarEventScenarioProfile;
    lookup: CalendarEventLookup;
    originDate: string;
  } | null = null,
): ForecastOrderPlan {
  const withheldScenario: ForecastDemandRiskScenario = {
    status: "withheld",
    method: "empirical-p80-horizon-residual",
    targetPercentile: 80,
    velocityTier: demandMargin?.tier ?? null,
    marginUnits: demandMargin?.marginUnits ?? null,
    calibrationOrigins: demandMargin?.calibrationOrigins ?? 0,
    calibrationWindows: demandMargin?.calibrationWindows ?? 0,
    holdoutOrigins: demandMargin?.holdoutOrigins ?? 0,
    holdoutCapture: demandMargin?.holdoutCapture ?? null,
    forecastUnits: null,
    preOrderArrivalShortageUnits: null,
    shortageUnits: null,
    cases: null,
    reason: demandMargin?.status === "ready"
      ? "The base order proposal is withheld; the paired scenario is unavailable."
      : demandMargin?.reason ?? "Historical calibration evidence is unavailable for this optional scenario.",
  };
  const base = {
    store: backtest.store,
    sku: backtest.sku,
    status: "withheld" as const,
    model: null,
    seasonalPeriodDays: backtest.modelSelection.seasonalPeriodDays,
    origins: 0,
    forecastUnits: null,
    horizonDays: backtest.horizonDays,
    onHand: null,
    inTransit: null,
    shortageUnits: null,
    preOrderArrivalShortageUnits: null,
    cases: null,
    casePack: null,
    moq: null,
    increment: null,
    withheldReason: "A forecast order proposal could not be validated.",
    mae: null,
    bias: null,
    demandRiskScenario: withheldScenario,
    calendarEventScenario: {
      status: "withheld" as const,
      method: "prequential-store-event-residual" as const,
      eventTypes: [] as string[],
      eventDays: 0,
      calibrationRows: 0,
      calibrationOrigins: 0,
      holdoutRows: 0,
      holdoutOrigins: 0,
      forecastUnits: null,
      addedDemandUnits: null,
      preOrderArrivalShortageUnits: null,
      shortageUnits: null,
      cases: null,
      reason: calendarScenarioContext?.profile.reason ??
        "A validated event-aware forecast is unavailable.",
    },
  };
  const sortedObservations = [...observations].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  if (
    sortedObservations.length === 0 ||
    sortedObservations.some(
      (row) => row.store !== backtest.store || row.sku !== backtest.sku,
    ) ||
    sortedObservations[0].date !== backtest.firstDate ||
    sortedObservations[sortedObservations.length - 1].date !== backtest.lastDate ||
    settings.lead + settings.coverage + settings.safety !== backtest.horizonDays
  )
    return {
      ...base,
      withheldReason:
        "Backtest identity, date range or order horizon does not match the supplied history.",
    };
  if (backtest.status !== "scored" || backtest.eligibleOrigins < 3)
    return { ...base, withheldReason: "At least three eligible rolling-origin folds are required." };
  const minimumOuterOrigins =
    backtest.seasonalPeriodMode === "auto" || backtest.seasonalPeriodDays === 365
      ? Math.max(8, Math.ceil(365 / backtest.horizonDays))
      : 8;
  if (
    backtest.selectionEvaluation.status !== "scored" ||
    backtest.selectionEvaluation.minimumOrigins !== minimumOuterOrigins ||
    backtest.selectionEvaluation.origins < minimumOuterOrigins
  )
    return {
      ...base,
      withheldReason: `Forecast requirement: at least ${minimumOuterOrigins} untouched outer windows; scored: ${backtest.selectionEvaluation.origins}.`,
    };
  const outer = backtest.selectionEvaluation;
  if (
    outer.daysScored !== outer.origins * backtest.horizonDays ||
    outer.horizonMae === null ||
    outer.horizonRmse === null ||
    outer.horizonBias === null ||
    outer.runRateHorizonMae === null ||
    outer.seasonalNaiveHorizonMae === null ||
    [
      outer.horizonMae,
      outer.horizonRmse,
      outer.horizonBias,
      outer.runRateHorizonMae,
      outer.seasonalNaiveHorizonMae,
    ].some((value) => !Number.isFinite(value)) ||
    outer.horizonMae < 0 ||
    outer.horizonRmse < 0 ||
    outer.runRateHorizonMae < 0 ||
    outer.seasonalNaiveHorizonMae < 0
  )
    return {
      ...base,
      withheldReason:
        "Outer evaluation metrics are incomplete or inconsistent with the scored horizon windows.",
    };
  if (Math.abs(outer.horizonBias) > 0.25 * outer.horizonMae)
    return {
      ...base,
      withheldReason:
        "The outer model-selection evaluation failed the 25% horizon-bias guard.",
    };
  if (
    outer.horizonMae >
    Math.min(outer.runRateHorizonMae, outer.seasonalNaiveHorizonMae)
  )
    return {
      ...base,
      withheldReason:
        "The outer model-selection evaluation did not beat both same-window ordering baselines.",
    };
  const winner = backtest.modelSelection;
  if (
    winner.status !== "selected" ||
    winner.model === null ||
    winner.seasonalPeriodDays === null ||
    winner.seasonalPeriodDays !== backtest.seasonalPeriodDays ||
    winner.origins < backtest.minimumOrigins ||
    winner.horizonMae === null ||
    winner.horizonBias === null ||
    !Number.isFinite(winner.horizonMae) ||
    !Number.isFinite(winner.horizonBias) ||
    winner.horizonMae < 0 ||
    Math.abs(winner.horizonBias) > 0.25 * winner.horizonMae
  )
    return { ...base, origins: winner.origins, withheldReason: "No inner-fold candidate has enough common windows and bias within 25% of its inner-fold horizon MAE." };
  const winnerModel = winner.model;
  const winnerMae = winner.horizonMae;
  const winnerBias = winner.horizonBias;
  const values = cleanDailyHistory(observations);
  if (!values)
    return { ...base, model: winnerModel, origins: winner.origins, mae: winnerMae, bias: winnerBias, withheldReason: "History has missing dates, unknown flags, stockout days or promotion days; quantity withheld." };
  const minimumTrainingDays = backtest.seasonalPeriodDays === 365
    ? 365 * 2 + 1
    : Math.max(56, backtest.seasonalPeriodDays * 2);
  if (values.length < minimumTrainingDays)
    return { ...base, model: winnerModel, origins: winner.origins, mae: winnerMae, bias: winnerBias, withheldReason: "Insufficient complete training history for the selected seasonal cycle." };
  let predicted = forecastDailyValues(
    values,
    winnerModel,
    backtest.horizonDays,
    backtest.seasonalPeriodDays,
    {
      trainingDates: [...observations].sort((left, right) => left.date.localeCompare(right.date)).map((row) => row.date),
      forecastStartDate: dateAfter(backtest.lastDate, 1),
    },
  );
  let forecastUnits = predicted.reduce((sum, value) => sum + value, 0);
  const matches = inventoryRows.filter(
    (row) => row.store === backtest.store && row.sku === backtest.sku,
  );
  if (matches.length !== 1)
    return { ...base, model: winnerModel, origins: winner.origins, forecastUnits, mae: winnerMae, bias: winnerBias, withheldReason: "A single matching store/SKU inventory row is required." };
  const stock = matches[0];
  const dataAge = dayDiff(today, stock.asOf);
  if (dataAge > settings.maxAge || dataAge < 0)
    return { ...base, model: winnerModel, origins: winner.origins, forecastUnits, mae: winnerMae, bias: winnerBias, withheldReason: "Inventory report is stale or future-dated." };
  if (
    stock.onHand === null ||
    stock.inTransit === null ||
    stock.casePack === null ||
    stock.moq === null ||
    stock.increment === null ||
    stock.casePack <= 0 ||
    stock.moq <= 0 ||
    stock.increment <= 0
  )
    return { ...base, model: winnerModel, origins: winner.origins, forecastUnits, mae: winnerMae, bias: winnerBias, withheldReason: "On-hand, in-transit, case pack, MOQ and increment are all required." };
  const historyAge = dayDiff(today, backtest.lastDate);
  if (!Number.isInteger(historyAge) || historyAge < 0 || historyAge > settings.maxAge)
    return { ...base, model: winnerModel, origins: winner.origins, forecastUnits, onHand: stock.onHand, inTransit: stock.inTransit, mae: winnerMae, bias: winnerBias, withheldReason: "Sales history is stale or future-dated." };
  if (historyAge > 0) {
    // The model's first step is the day after the final observed sale. Skip
    // elapsed days so the planning vector starts the day after the inventory snapshot.
    predicted = forecastDailyValues(
      values,
      winnerModel,
      backtest.horizonDays + historyAge,
      backtest.seasonalPeriodDays,
      {
        trainingDates: [...observations].sort((left, right) => left.date.localeCompare(right.date)).map((row) => row.date),
        forecastStartDate: dateAfter(backtest.lastDate, 1),
      },
    ).slice(historyAge);
    forecastUnits = predicted.reduce((sum, value) => sum + value, 0);
  }
  if (backtest.lastDate > stock.asOf)
    return { ...base, model: winnerModel, origins: winner.origins, forecastUnits, onHand: stock.onHand, inTransit: stock.inTransit, mae: winnerMae, bias: winnerBias, withheldReason: "Inventory snapshot predates the latest sales history." };
  const matchingReceipts = inboundReceipts.filter(
    (receipt) => receipt.store === backtest.store && receipt.sku === backtest.sku,
  );
  const scheduledUnits = matchingReceipts.reduce((sum, receipt) => sum + receipt.units, 0);
  if (
    matchingReceipts.some((receipt) => !Number.isFinite(receipt.units) || receipt.units <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(receipt.expectedDate)) ||
    Math.abs(scheduledUnits - stock.inTransit) > 1e-9
  )
    return { ...base, model: winnerModel, origins: winner.origins, forecastUnits, onHand: stock.onHand, inTransit: stock.inTransit, mae: winnerMae, bias: winnerBias, withheldReason: "Dated inbound receipts are missing or do not reconcile exactly with reported in-transit units." };
  const horizonStart = new Date(Date.parse(`${today}T00:00:00.000Z`) + 86_400_000);
  const horizonReceipts = [];
  for (const receipt of matchingReceipts) {
    const parsedDate = Date.parse(`${receipt.expectedDate}T00:00:00.000Z`);
    if (!Number.isFinite(parsedDate) || new Date(parsedDate).toISOString().slice(0, 10) !== receipt.expectedDate || receipt.expectedDate <= stock.asOf)
      return { ...base, model: winnerModel, origins: winner.origins, forecastUnits, onHand: stock.onHand, inTransit: stock.inTransit, mae: winnerMae, bias: winnerBias, withheldReason: "An inbound receipt is overdue, invalid or dated before the inventory snapshot." };
    const dayIndex = Math.floor((parsedDate - horizonStart.getTime()) / 86_400_000);
    if (dayIndex >= 0 && dayIndex < backtest.horizonDays)
      horizonReceipts.push({ dayIndex, units: receipt.units });
  }
  const projection = projectInboundSupply(stock.onHand, predicted, settings.lead, horizonReceipts);
  if (projection.preOrderArrivalShortageUnits > 0)
    return { ...base, model: winnerModel, origins: winner.origins, forecastUnits, onHand: stock.onHand, inTransit: stock.inTransit, preOrderArrivalShortageUnits: projection.preOrderArrivalShortageUnits, mae: winnerMae, bias: winnerBias, withheldReason: "Projected demand exceeds on-hand stock and dated arrivals before a new order can arrive; expedite or transfer first." };
  const shortageUnits = projection.requiredOrderUnits;
  const cases = roundCases(shortageUnits, stock.casePack, stock.moq, stock.increment);
  let demandRiskScenario = withheldScenario;
  if (demandMargin?.status === "ready" && demandMargin.marginUnits !== null && demandMargin.tier !== null) {
    if (demandMargin.marginUnits === 0) {
      demandRiskScenario = {
        ...withheldScenario,
        status: "ready",
        forecastUnits,
        preOrderArrivalShortageUnits: projection.preOrderArrivalShortageUnits,
        shortageUnits,
        cases,
        reason: null,
      };
    } else if (forecastUnits > 0) {
      const scenarioDaily = predicted.map((units) => units + demandMargin.marginUnits! * units / forecastUnits);
      const scenarioProjection = projectInboundSupply(stock.onHand, scenarioDaily, settings.lead, horizonReceipts);
      demandRiskScenario = {
        ...withheldScenario,
        status: scenarioProjection.preOrderArrivalShortageUnits > 0 ? "withheld" : "ready",
        forecastUnits: scenarioProjection.forecastUnits,
        preOrderArrivalShortageUnits: scenarioProjection.preOrderArrivalShortageUnits,
        shortageUnits: scenarioProjection.requiredOrderUnits,
        cases: scenarioProjection.preOrderArrivalShortageUnits > 0
          ? null
          : roundCases(scenarioProjection.requiredOrderUnits, stock.casePack, stock.moq, stock.increment),
        reason: scenarioProjection.preOrderArrivalShortageUnits > 0
          ? "The high-demand scenario projects a shortage before an order can arrive; expedite or transfer first."
          : null,
      };
    } else {
      demandRiskScenario = { ...withheldScenario, reason: "The base forecast is zero, so a seasonal allocation for the positive residual margin is unavailable." };
    }
  }
  let calendarEventScenario: ForecastOrderPlan["calendarEventScenario"] =
    base.calendarEventScenario;
  if (calendarScenarioContext) {
    const eventDates: Array<{ dayIndex: number; eventType: string }> = [];
    const supportedEffects = new Map<string, NonNullable<
      CalendarEventScenarioProfile["effects"][number]
    >>();
    let eventReason: string | null = null;
    if (calendarScenarioContext.profile.status !== "ready") {
      eventReason = calendarScenarioContext.profile.reason ??
        "No event type passed the calibration and holdout gates.";
    } else if (calendarScenarioContext.originDate !==
      new Date(Date.parse(`${today}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10)) {
      eventReason = "The event calendar origin does not match the current order horizon.";
    } else {
      for (let dayIndex = 0; dayIndex < predicted.length; dayIndex += 1) {
        const targetDate = new Date(
          Date.parse(`${today}T00:00:00.000Z`) + (dayIndex + 1) * 86_400_000,
        ).toISOString().slice(0, 10);
        const calendar = calendarScenarioContext.lookup(
          backtest.store,
          targetDate,
          calendarScenarioContext.originDate,
        );
        if (calendar.status !== "known") {
          eventReason = "Event calendar coverage is unknown for a date in the order horizon.";
          break;
        }
        if (calendar.eventTypes.length > 1) {
          eventReason = "Multiple event types overlap on one forecast date; their combined effect is unvalidated.";
          break;
        }
        if (!calendar.eventTypes.length) continue;
        const eventType = calendar.eventTypes[0];
        const effect = calendarScenarioContext.profile.effects.find((item) =>
          item.store === backtest.store && item.eventType === eventType &&
          item.seasonalPeriodDays === backtest.modelSelection.seasonalPeriodDays,
        );
        if (!effect || effect.status !== "ready" || effect.multiplier === null) {
          eventReason = "The event type has insufficient earlier support or failed its untouched holdout gate.";
          break;
        }
        eventDates.push({ dayIndex, eventType });
        supportedEffects.set(eventType, effect);
      }
    }
    if (!eventReason && !eventDates.length)
      eventReason = "No known event date falls inside the order horizon.";
    if (!eventReason) {
      const adjustedDaily = [...predicted];
      for (const event of eventDates) {
        const effect = supportedEffects.get(event.eventType)!;
        adjustedDaily[event.dayIndex] = Math.max(
          0,
          (adjustedDaily[event.dayIndex] + 1) * effect.multiplier! - 1,
        );
      }
      const eventProjection = projectInboundSupply(
        stock.onHand,
        adjustedDaily,
        settings.lead,
        horizonReceipts,
      );
      const eventForecastUnits = adjustedDaily.reduce((sum, value) => sum + value, 0);
      const effects = [...supportedEffects.values()];
      const calibrationRows = effects.reduce((sum, effect) => sum + effect.calibrationRows, 0);
      const calibrationOrigins = Math.min(...effects.map((effect) => effect.calibrationOrigins));
      const holdoutRows = effects.reduce((sum, effect) => sum + effect.holdoutRows, 0);
      const holdoutOrigins = Math.min(...effects.map((effect) => effect.holdoutOrigins));
      const preOrderShortage = eventProjection.preOrderArrivalShortageUnits;
      calendarEventScenario = {
        status: preOrderShortage > 0 ? "withheld" : "ready",
        method: "prequential-store-event-residual",
        eventTypes: [...supportedEffects.keys()].sort(),
        eventDays: eventDates.length,
        calibrationRows,
        calibrationOrigins,
        holdoutRows,
        holdoutOrigins,
        forecastUnits: preOrderShortage > 0 ? null : eventForecastUnits,
        addedDemandUnits: preOrderShortage > 0 ? null : eventForecastUnits - forecastUnits,
        preOrderArrivalShortageUnits: preOrderShortage > 0 ? preOrderShortage : null,
        shortageUnits: preOrderShortage > 0 ? null : eventProjection.requiredOrderUnits,
        cases: preOrderShortage > 0
          ? null
          : roundCases(eventProjection.requiredOrderUnits, stock.casePack, stock.moq, stock.increment),
        reason: preOrderShortage > 0
          ? "The event scenario projects a shortage before a new order can arrive; expedite or transfer first."
          : null,
      };
    } else {
      calendarEventScenario = { ...base.calendarEventScenario, reason: eventReason };
    }
  }
  return {
    ...base,
    status: "ready",
    model: winnerModel,
    origins: winner.origins,
    forecastUnits,
    onHand: stock.onHand,
    inTransit: stock.inTransit,
    shortageUnits,
    preOrderArrivalShortageUnits: projection.preOrderArrivalShortageUnits,
    cases,
    casePack: stock.casePack,
    moq: stock.moq,
    increment: stock.increment,
    withheldReason: null,
    mae: winnerMae,
    bias: winnerBias,
    demandRiskScenario,
    calendarEventScenario,
  };
}
export function calculate(
  dataset: Dataset,
  store: Store,
  settings: Settings = defaults,
  today = new Date().toISOString().slice(0, 10),
): Evidence[] {
  const rows: Evidence[] = [];
  const prices = new Map(dataset.current.map((p) => [p.sku, p]));
  const offers = new Map(dataset.future.map((p) => [p.sku, p]));
  const references = new Map<string, Dataset["stocks"]>();
  for (const s of dataset.stocks)
    references.set(s.sku, [...(references.get(s.sku) ?? []), s]);
  for (const stock of dataset.stocks.filter((s) => s.store === store)) {
    const current = prices.get(stock.sku);
    const future = offers.get(stock.sku);
    const reasons: string[] = [];
    for (const k of [
      "onHand",
      "inTransit",
      "sales14",
      "sales90",
      "casePack",
      "moq",
      "increment",
    ] as const)
      if (stock[k] === null)
        reasons.push(`Missing ${k}; precise quantity withheld.`);
    if (
      dayDiff(today, stock.asOf) > settings.maxAge ||
      dayDiff(today, stock.asOf) < 0
    )
      reasons.push("Inventory report is stale or future-dated.");
    const daily =
      stock.sales14 !== null && stock.sales90 !== null
        ? (stock.sales14 / 14) * settings.recentWeight +
          (stock.sales90 / 90) * (1 - settings.recentWeight)
        : null;
    const donors = (references.get(stock.sku) ?? [])
      .filter((s) => s.store !== store)
      .map((s) => {
        const valid =
          s.onHand !== null &&
          s.sales14 !== null &&
          (s.casePack === null || s.casePack === stock.casePack) &&
          stock.casePack !== null &&
          dayDiff(today, s.asOf) <= settings.maxAge &&
          dayDiff(today, s.asOf) >= 0;
        const reserve = valid
          ? Math.ceil(
              (s.sales14! / 14) *
                (settings.coverage + settings.lead + settings.safety),
            )
          : null;
        const available = valid ? Math.max(0, s.onHand! - reserve!) : null;
        return {
          store: s.store,
          onHand: s.onHand,
          sales14: s.sales14,
          reserve,
          available,
          cases: valid ? Math.floor(available! / stock.casePack!) : null,
          reason: valid
            ? "On-hand only, after donor reserve; no automatic allocation."
            : "Missing, stale or incompatible reference data; transfer withheld.",
        };
      });
    for (const list of ["regular", "lto"] as const) {
      if (list === "lto" && !current?.promo && !future?.promo) continue;
      const warnings = [...reasons];
      const priceRow = list === "lto" && future?.promo ? future : current;
      const start = list === "lto" ? (priceRow?.start ?? null) : null;
      const end = list === "lto" ? (priceRow?.end ?? null) : null;
      const activePromo =
        current?.promo &&
        current.start &&
        current.end &&
        current.start <= today &&
        current.end >= today;
      const price =
        list === "lto"
          ? (priceRow?.promo ?? null)
          : activePromo
            ? current.promo
            : (current?.price ?? null);
      if (
        !current ||
        dayDiff(today, current.asOf) > settings.maxAge ||
        dayDiff(today, current.asOf) < 0
      )
        warnings.push("Current price missing, stale or future-dated.");
      if (list === "lto" && (!start || !end))
        warnings.push(
          "Promotion dates unconfirmed; precise promotional quantity withheld.",
        );
      if (list === "lto" && end && end < today)
        warnings.push("Promotion has ended.");
      if (
        list === "lto" &&
        priceRow &&
        (dayDiff(today, priceRow.asOf) > settings.maxAge ||
          dayDiff(today, priceRow.asOf) < 0)
      )
        warnings.push("Promotional price report stale or future-dated.");
      const window =
        start && end
          ? Math.max(0, dayDiff(end, start > today ? start : today) + 1)
          : null;
      const days =
        list === "regular"
          ? settings.coverage + settings.lead + settings.safety
          : window !== null && start
            ? window * settings.uplift +
              settings.lead +
              settings.safety +
              Math.max(0, dayDiff(start, today))
            : null;
      const target =
        daily !== null && days !== null ? Math.ceil(daily * days) : null;
      const shortage =
        target !== null && stock.onHand !== null && stock.inTransit !== null
          ? Math.max(0, target - stock.onHand - stock.inTransit)
          : null;
      const blocked = warnings.length > 0;
      const cases =
        !blocked && shortage !== null
          ? roundCases(shortage, stock.casePack!, stock.moq!, stock.increment!)
          : null;
      let action: Evidence["action"] = cases
        ? "buy"
        : cases === 0
          ? "no-action"
          : "wait";
      if (list === "lto" && start && start > today && cases) action = "wait";
      if (
        list === "regular" &&
        cases &&
        donors.some((d) => d.cases !== null && d.cases >= cases)
      )
        action = "transfer";
      if (
        list === "regular" &&
        cases &&
        future?.promo &&
        future.start &&
        future.end &&
        future.end >= future.start &&
        future.start > today &&
        dayDiff(today, future.asOf) <= settings.maxAge &&
        dayDiff(today, future.asOf) >= 0 &&
        price &&
        future.promo < price &&
        stock.onHand! >=
          Math.ceil(
            daily! *
              (dayDiff(future.start, today) + settings.lead + settings.safety),
          )
      ) {
        action = "wait";
        warnings.push(
          "Enough on-hand stock until the dated future offer plus lead and safety; review before buying.",
        );
      }
      const steps = [
        daily === null
          ? "Demand rate unavailable."
          : `${stock.sales14}/14 × ${settings.recentWeight} + ${stock.sales90}/90 × ${1 - settings.recentWeight} = ${daily.toFixed(3)} units/day.`,
        target === null
          ? "Target unavailable: confirmed dates or sales are missing."
          : list === "lto"
            ? `Target = ceil(${daily?.toFixed(3)} × (${window} promotion days × ${settings.uplift} proposed uplift + lead, safety and pre-offer days)) = ${target} units. Future-price quantities are planning only until the report start date.`
            : `Target = ceil(${daily?.toFixed(3)} × ${days} days) = ${target} units.`,
        shortage === null
          ? "Net shortage unavailable."
          : `Shortage = max(0, ${target} − ${stock.onHand} on hand − ${stock.inTransit} in transit) = ${shortage} units.`,
        cases === null
          ? "Cases withheld until blocking data issues are resolved."
          : `${shortage} units ÷ ${stock.casePack} units/case; minimum ${stock.moq}, increment ${stock.increment}; round up = ${cases} cases.`,
      ];
      const content = {
        sku: stock.sku,
        store,
        list,
        stock,
        settings,
        today,
        price,
        target,
        shortage,
        cases,
        action,
        donors,
        start,
        end,
      };
      rows.push({
        id: createHash("sha256")
          .update(JSON.stringify(content))
          .digest("hex")
          .slice(0, 16),
        sku: stock.sku,
        store,
        list,
        name: stock.name,
        category: stock.category,
        stock,
        daily,
        target,
        shortage,
        cases,
        action,
        price,
        cost:
          cases !== null && price !== null
            ? cases * stock.casePack! * price
            : null,
        savings:
          list === "lto" && price !== null && current
            ? current.price - price
            : null,
        promotion:
          list === "lto"
            ? start && end
              ? `${start} → ${end} (report dates)`
              : "Dates unconfirmed — review required"
            : "Regular coverage",
        start,
        end,
        donors,
        reasons: warnings,
        steps,
        blocked,
      });
    }
  }
  return rows;
}
