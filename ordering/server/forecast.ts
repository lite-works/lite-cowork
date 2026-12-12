import type {
  BacktestResult,
  BacktestScore,
  DemandObservation,
  ForecastCandidate,
  ForecastDateContext,
} from "../src/domain.js";
import { diagnosticForecastCandidates, forecastCandidates } from "../src/domain.js";
import {
  forecastDailyValues,
  selectEtsDiagnosticModel,
  selectForecastModel,
} from "./rules.js";

interface DailyPoint {
  date: string;
  demand: number | null;
}

const dayMs = 86_400_000;
const minimumInnerOrigins = 3;
const minimumWeeklyOuterOrigins = 8;
const minimumTrainingWindowDays = 56;
const runRateWindowDays = 28;

function isoDate(value: string) {
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value)
    throw new Error(`Invalid history date: ${value}`);
  return timestamp;
}

function summarize(
  model: ForecastCandidate,
  errors: number[],
  horizonErrors: number[],
  minimumOrigins: number,
): BacktestScore {
  const origins = horizonErrors.length;
  if (origins < minimumOrigins)
    return {
      model,
      origins,
      daysScored: errors.length,
      mae: null,
      rmse: null,
      bias: null,
      horizonMae: null,
      horizonRmse: null,
      horizonBias: null,
      status: "too-few-origins",
    };
  return {
    model,
    origins,
    daysScored: errors.length,
    mae: errors.reduce((sum, error) => sum + Math.abs(error), 0) / errors.length,
    rmse: Math.sqrt(errors.reduce((sum, error) => sum + error ** 2, 0) / errors.length),
    bias: errors.reduce((sum, error) => sum + error, 0) / errors.length,
    horizonMae:
      horizonErrors.reduce((sum, error) => sum + Math.abs(error), 0) / origins,
    horizonRmse: Math.sqrt(
      horizonErrors.reduce((sum, error) => sum + error ** 2, 0) / origins,
    ),
    horizonBias: horizonErrors.reduce((sum, error) => sum + error, 0) / origins,
    status: "scored",
  };
}

function createScoreMap() {
  return new Map<ForecastCandidate, { dailyErrors: number[]; horizonErrors: number[] }>(
    forecastCandidates.map((model) => [
      model,
      { dailyErrors: [], horizonErrors: [] },
    ]),
  );
}

function addCandidateScores(
  scores: ReturnType<typeof createScoreMap>,
  training: number[],
  actual: number[],
  horizonDays: number,
  seasonalPeriodDays: number,
  calendar: ForecastDateContext,
) {
  for (const model of forecastCandidates) {
    try {
      const predicted = forecastDailyValues(
        training,
        model,
        horizonDays,
        seasonalPeriodDays,
        calendar,
      );
      const errors = predicted.map((demand, index) => demand - actual[index]);
      scores.get(model)!.dailyErrors.push(...errors);
      scores.get(model)!.horizonErrors.push(
        predicted.reduce((sum, value) => sum + value, 0) -
          actual.reduce((sum, value) => sum + value, 0),
      );
    } catch {
      // SBA is ineligible for this origin without at least three events.
    }
  }
}

type SeasonalPeriod = 7 | 365;
type SeasonalScores = Map<SeasonalPeriod, ReturnType<typeof createScoreMap>>;

function createSeasonalScores(periods: readonly SeasonalPeriod[]): SeasonalScores {
  return new Map(periods.map((period) => [period, createScoreMap()]));
}

function scoreListFor(
  scores: ReturnType<typeof createScoreMap>,
): BacktestScore[] {
  return Array.from(scores, ([model, score]) =>
    summarize(model, score.dailyErrors, score.horizonErrors, minimumInnerOrigins),
  ).map((score) =>
    ((score.model.startsWith("SBA") || score.model.startsWith("weekday-TSB")) &&
    score.origins === 0)
      ? { ...score, status: "not-enough-events" as const }
      : score,
  );
}

function selectSeasonalProcedure(
  scoresByPeriod: SeasonalScores,
  eligibleOrigins: number,
): { seasonalPeriodDays: SeasonalPeriod; model: ForecastCandidate; horizonMae: number; horizonBias: number } | null {
  const choices = [...scoresByPeriod.entries()].flatMap(([seasonalPeriodDays, scores]) => {
    const selected = selectForecastModel(scoreListFor(scores), eligibleOrigins);
    return selected && selected.horizonMae !== null && selected.horizonBias !== null
      ? [{ seasonalPeriodDays, model: selected.model, horizonMae: selected.horizonMae, horizonBias: selected.horizonBias }]
      : [];
  });
  return choices.sort((left, right) =>
    left.horizonMae - right.horizonMae || left.seasonalPeriodDays - right.seasonalPeriodDays,
  )[0] ?? null;
}

function selectSeasonalNaivePeriod(
  scoresByPeriod: SeasonalScores,
  eligibleOrigins: number,
): SeasonalPeriod | null {
  const choices = [...scoresByPeriod.entries()].flatMap(([period, scores]) => {
    const score = scoreListFor(scores).find((item) => item.model === "seasonal-naive");
    return score?.status === "scored" && score.origins === eligibleOrigins &&
      score.horizonMae !== null && score.horizonBias !== null &&
      Number.isFinite(score.horizonMae) && Number.isFinite(score.horizonBias) &&
      Math.abs(score.horizonBias) <= 0.25 * score.horizonMae
      ? [{ period, horizonMae: score.horizonMae }]
      : [];
  });
  return choices.sort((left, right) =>
    left.horizonMae - right.horizonMae || left.period - right.period,
  )[0]?.period ?? null;
}

/**
 * Expanding-window backtest with nested evaluation of the model-selection
 * procedure. Outer holdouts score a model selected only from earlier inner
 * folds; the separate candidate scores remain comparative screening metrics.
 */
export function rollingOriginBacktest(
  observations: DemandObservation[],
  options: { horizonDays: number; seasonalPeriodDays?: SeasonalPeriod; seasonalPeriodMode?: "fixed" | "auto" },
  onOuterForecast?: (row: {
    originDate: string;
    model: ForecastCandidate;
    seasonalPeriodDays: SeasonalPeriod;
    leadDay: number;
    actual: number;
    forecast: number;
  }) => void,
): BacktestResult {
  return runRollingOriginBacktest(observations, options, true, onOuterForecast);
}

function runRollingOriginBacktest(
  observations: DemandObservation[],
  options: { horizonDays: number; seasonalPeriodDays?: SeasonalPeriod; seasonalPeriodMode?: "fixed" | "auto" },
  evaluateSelection: boolean,
  onOuterForecast?: Parameters<typeof rollingOriginBacktest>[2],
): BacktestResult {
  const { horizonDays } = options;
  const seasonalPeriodMode = options.seasonalPeriodMode ?? "fixed";
  const requestedSeasonalPeriod = options.seasonalPeriodDays ?? 7;
  const seasonalPeriods: SeasonalPeriod[] = seasonalPeriodMode === "auto"
    ? [7, 365]
    : [requestedSeasonalPeriod];
  let seasonalPeriodDays: SeasonalPeriod = requestedSeasonalPeriod;
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90)
    throw new Error("Forecast horizon must be an integer from 1 to 90 days.");
  if (![7, 365].includes(requestedSeasonalPeriod))
    throw new Error("Seasonal period must be 7 or 365 days.");
  if (!["fixed", "auto"].includes(seasonalPeriodMode))
    throw new Error("Seasonal period mode must be fixed or auto.");
  if (!observations.length) throw new Error("Historical sales are required.");

  const { store, sku } = observations[0];
  if (observations.some((row) => row.store !== store || row.sku !== sku))
    throw new Error("Backtest requires exactly one store/SKU series.");
  const byDate = new Map<string, DemandObservation>();
  for (const row of observations) {
    isoDate(row.date);
    if (!Number.isFinite(row.unitsSold) || row.unitsSold < 0)
      throw new Error("Historical units sold must be a non-negative number.");
    if (byDate.has(row.date))
      throw new Error(`Duplicate history date: ${row.date}`);
    byDate.set(row.date, row);
  }
  const sortedDates = [...byDate.keys()].sort();
  const first = isoDate(sortedDates[0]);
  const last = isoDate(sortedDates[sortedDates.length - 1]);
  if (last - first > 3653 * dayMs)
    throw new Error("Backtesting supports at most ten years of history.");
  const points: DailyPoint[] = [];
  let missingDays = 0;
  let unknownFlagDays = 0;
  let stockoutDays = 0;
  let promotionDays = 0;
  for (let timestamp = first; timestamp <= last; timestamp += dayMs) {
    const date = new Date(timestamp).toISOString().slice(0, 10);
    const observation = byDate.get(date);
    if (!observation) {
      missingDays += 1;
      points.push({ date, demand: null });
      continue;
    }
    if (observation.stockout === null || observation.promotion === null)
      unknownFlagDays += 1;
    if (observation.stockout === true) stockoutDays += 1;
    if (observation.promotion === true) promotionDays += 1;
    const clean = observation.stockout === false && observation.promotion === false;
    points.push({ date, demand: clean ? observation.unitsSold : null });
  }

  const scoresByPeriod = createSeasonalScores(seasonalPeriods);
  const selectionScoresByPeriod = createSeasonalScores(seasonalPeriods);
  const minimumTrainingDays = seasonalPeriodMode === "auto" || requestedSeasonalPeriod === 365
    ? 365 * 2 + 1
    : Math.max(minimumTrainingWindowDays, runRateWindowDays, requestedSeasonalPeriod * 2);
  const minimumOuterOrigins = seasonalPeriodMode === "auto" || requestedSeasonalPeriod === 365
    ? Math.max(minimumWeeklyOuterOrigins, Math.ceil(365 / horizonDays))
    : minimumWeeklyOuterOrigins;
  const selectionDailyErrors: number[] = [];
  const selectionHorizonErrors: number[] = [];
  const runRateHorizonErrors: number[] = [];
  const seasonalNaiveHorizonErrors: number[] = [];
  const etsFamilyDailyErrors: number[] = [];
  const etsFamilyHorizonErrors: number[] = [];
  const etsFamilyRunRateErrors: number[] = [];
  const etsFamilySeasonalNaiveErrors: number[] = [];
  const etsSelectedModels = new Map<ForecastCandidate, number>();
  const etsSelectionsByOrigin: Array<{ originDate: string; model: ForecastCandidate }> = [];
  let eligibleOrigins = 0;
  let innerEligibleOrigins = 0;
  let nextInnerOrigin = minimumTrainingDays;
  for (
    let origin = minimumTrainingDays;
    origin + horizonDays <= points.length;
    origin += horizonDays
  ) {
    const training = points.slice(0, origin);
    const holdout = points.slice(origin, origin + horizonDays);
    if (
      training.some((point) => point.demand === null) ||
      holdout.some((point) => point.demand === null)
    )
      continue;
    eligibleOrigins += 1;
    const values = training.map((point) => point.demand!);
    const actual = holdout.map((point) => point.demand!);
    for (const period of seasonalPeriods)
      addCandidateScores(scoresByPeriod.get(period)!, values, actual, horizonDays, period, {
        trainingDates: training.map((point) => point.date),
        forecastStartDate: holdout[0].date,
      });
    if (evaluateSelection) {
      while (nextInnerOrigin + horizonDays <= origin) {
        const innerTraining = points.slice(0, nextInnerOrigin);
        const innerHoldout = points.slice(
          nextInnerOrigin,
          nextInnerOrigin + horizonDays,
        );
        if (
          innerTraining.every((point) => point.demand !== null) &&
          innerHoldout.every((point) => point.demand !== null)
        ) {
          innerEligibleOrigins += 1;
          for (const period of seasonalPeriods)
            addCandidateScores(
              selectionScoresByPeriod.get(period)!,
              innerTraining.map((point) => point.demand!),
              innerHoldout.map((point) => point.demand!),
              horizonDays,
              period,
              {
                trainingDates: innerTraining.map((point) => point.date),
                forecastStartDate: innerHoldout[0].date,
              },
            );
        }
        nextInnerOrigin += horizonDays;
      }
      const selected = selectSeasonalProcedure(selectionScoresByPeriod, innerEligibleOrigins);
      const selectedNaivePeriod = selectSeasonalNaivePeriod(selectionScoresByPeriod, innerEligibleOrigins);
      if (selected && innerEligibleOrigins >= minimumInnerOrigins) {
        seasonalPeriodDays = selected.seasonalPeriodDays;
        const predicted = forecastDailyValues(
          values,
          selected.model,
          horizonDays,
          selected.seasonalPeriodDays,
          { trainingDates: training.map((point) => point.date), forecastStartDate: holdout[0].date },
        );
        if (onOuterForecast) {
          predicted.forEach((forecast, index) => onOuterForecast({
            originDate: points[origin].date,
            model: selected.model,
            seasonalPeriodDays: selected.seasonalPeriodDays,
            leadDay: index + 1,
            actual: actual[index],
            forecast,
          }));
        }
        const errors = predicted.map((demand, index) => demand - actual[index]);
        selectionDailyErrors.push(...errors);
        selectionHorizonErrors.push(
          predicted.reduce((sum, value) => sum + value, 0) -
            actual.reduce((sum, value) => sum + value, 0),
        );
        const runRateBaseline = forecastDailyValues(values, "run-rate-28", horizonDays, selected.seasonalPeriodDays);
        runRateHorizonErrors.push(runRateBaseline.reduce((sum, value) => sum + value, 0) - actual.reduce((sum, value) => sum + value, 0));
        if (selectedNaivePeriod !== null) {
          const seasonalBaseline = forecastDailyValues(values, "seasonal-naive", horizonDays, selectedNaivePeriod, {
            trainingDates: training.map((point) => point.date), forecastStartDate: holdout[0].date,
          });
          seasonalNaiveHorizonErrors.push(seasonalBaseline.reduce((sum, value) => sum + value, 0) - actual.reduce((sum, value) => sum + value, 0));
        }
      }
      // Evaluate an ETS-only selection procedure separately. Its parameters
      // are chosen from inner folds at this origin; this outer holdout is used
      // only to score that frozen choice and never enters order selection.
      const etsSelected = selectEtsDiagnosticModel(
        scoreListFor(selectionScoresByPeriod.get(selected?.seasonalPeriodDays ?? requestedSeasonalPeriod)!),
        innerEligibleOrigins,
      );
      if (selected && etsSelected && innerEligibleOrigins >= minimumInnerOrigins) {
        const predicted = forecastDailyValues(
          values,
          etsSelected.model,
          horizonDays,
          selected.seasonalPeriodDays,
          { trainingDates: training.map((point) => point.date), forecastStartDate: holdout[0].date },
        );
        const actualTotal = actual.reduce((sum, value) => sum + value, 0);
        const predictedTotal = predicted.reduce((sum, value) => sum + value, 0);
        etsFamilyDailyErrors.push(
          ...predicted.map((value, index) => value - actual[index]),
        );
        etsFamilyHorizonErrors.push(predictedTotal - actualTotal);
        etsSelectedModels.set(
          etsSelected.model,
          (etsSelectedModels.get(etsSelected.model) ?? 0) + 1,
        );
        etsSelectionsByOrigin.push({
          originDate: points[origin].date,
          model: etsSelected.model,
        });
        for (const [model, errors] of [
          ["run-rate-28", etsFamilyRunRateErrors],
          ["seasonal-naive", etsFamilySeasonalNaiveErrors],
        ] as const) {
          const baseline = forecastDailyValues(
            values,
            model,
            horizonDays,
            selected.seasonalPeriodDays,
            { trainingDates: training.map((point) => point.date), forecastStartDate: holdout[0].date },
          );
          errors.push(
            baseline.reduce((sum, value) => sum + value, 0) - actualTotal,
          );
        }
      }
    }
  }

  // The nested outer selectors above must stay frozen at their historical
  // origins. For the deployed selector, however, every fully observed clean
  // horizon through the final date is now historical evidence. Score any
  // remaining folds separately so they cannot affect earlier outer choices
  // or the untouched outer evaluation.
  const finalSelectionScoresByPeriod = createSeasonalScores(seasonalPeriods);
  for (const period of seasonalPeriods)
    for (const model of forecastCandidates) {
      const source = selectionScoresByPeriod.get(period)!.get(model)!;
      const target = finalSelectionScoresByPeriod.get(period)!.get(model)!;
      target.dailyErrors.push(...source.dailyErrors);
      target.horizonErrors.push(...source.horizonErrors);
    }
  let finalEligibleOrigins = innerEligibleOrigins;
  for (
    let finalOrigin = nextInnerOrigin;
    finalOrigin + horizonDays <= points.length;
    finalOrigin += horizonDays
  ) {
    const training = points.slice(0, finalOrigin);
    const holdout = points.slice(finalOrigin, finalOrigin + horizonDays);
    if (
      training.every((point) => point.demand !== null) &&
      holdout.every((point) => point.demand !== null)
    ) {
      finalEligibleOrigins += 1;
      for (const period of seasonalPeriods)
        addCandidateScores(
          finalSelectionScoresByPeriod.get(period)!,
          training.map((point) => point.demand!),
          holdout.map((point) => point.demand!),
          horizonDays,
          period,
          {
            trainingDates: training.map((point) => point.date),
            forecastStartDate: holdout[0].date,
          },
        );
    }
  }
  const finalProcedure = selectSeasonalProcedure(finalSelectionScoresByPeriod, finalEligibleOrigins);
  seasonalPeriodDays = finalProcedure?.seasonalPeriodDays ?? requestedSeasonalPeriod;
  const finalModel = finalProcedure
    ? { model: finalProcedure.model, horizonMae: finalProcedure.horizonMae, horizonBias: finalProcedure.horizonBias }
    : null;
  const scoreList = scoreListFor(scoresByPeriod.get(seasonalPeriodDays)!);
  const hasScoredModel = seasonalPeriods.some((period) =>
    scoreListFor(scoresByPeriod.get(period)!).some((score) => score.status === "scored"),
  );
  const status = hasScoredModel
    ? "scored"
      : points.length < minimumTrainingDays + horizonDays * minimumInnerOrigins
      ? "insufficient-clean-history"
      : "insufficient-origins";
  const selectionOrigins = selectionHorizonErrors.length;
  const selectionScored = selectionOrigins >= minimumOuterOrigins &&
    runRateHorizonErrors.length === selectionOrigins &&
    seasonalNaiveHorizonErrors.length === selectionOrigins;
  const etsFamilyOrigins = etsFamilyHorizonErrors.length;
  const etsFamilyScored = etsFamilyOrigins >= minimumOuterOrigins;
  return {
    store,
    sku,
    horizonDays,
    seasonalPeriodDays,
    seasonalPeriodMode,
    status,
    firstDate: sortedDates[0],
    lastDate: sortedDates[sortedDates.length - 1],
    calendarDays: points.length,
    missingDays,
    unknownFlagDays,
    stockoutDays,
    promotionDays,
    eligibleOrigins,
    minimumOrigins: minimumInnerOrigins,
    scores: scoreList,
    modelSelection: {
      model: finalModel?.model ?? null,
      seasonalPeriodDays: finalProcedure?.seasonalPeriodDays ?? null,
      origins: finalEligibleOrigins,
      horizonMae: finalModel?.horizonMae ?? null,
      horizonBias: finalModel?.horizonBias ?? null,
      status: finalModel ? "selected" : "no-eligible-model",
    },
    selectionEvaluation: {
      origins: selectionOrigins,
      minimumOrigins: minimumOuterOrigins,
      daysScored: selectionDailyErrors.length,
      horizonMae: selectionScored
        ? selectionHorizonErrors.reduce((sum, error) => sum + Math.abs(error), 0) /
          selectionOrigins
        : null,
      horizonRmse: selectionScored
        ? Math.sqrt(
            selectionHorizonErrors.reduce((sum, error) => sum + error ** 2, 0) /
              selectionOrigins,
          )
        : null,
      horizonBias: selectionScored
        ? selectionHorizonErrors.reduce((sum, error) => sum + error, 0) /
          selectionOrigins
        : null,
      runRateHorizonMae: selectionScored
        ? runRateHorizonErrors.reduce((sum, error) => sum + Math.abs(error), 0) /
          selectionOrigins
        : null,
      seasonalNaiveHorizonMae: selectionScored
        ? seasonalNaiveHorizonErrors.reduce(
            (sum, error) => sum + Math.abs(error),
            0,
          ) / selectionOrigins
        : null,
      status: selectionScored ? "scored" : "too-few-origins",
    },
    etsFamilyEvaluation: {
      origins: etsFamilyOrigins,
      minimumOrigins: minimumOuterOrigins,
      daysScored: etsFamilyDailyErrors.length,
      horizonMae: etsFamilyScored
        ? etsFamilyHorizonErrors.reduce((sum, error) => sum + Math.abs(error), 0) /
          etsFamilyOrigins
        : null,
      horizonBias: etsFamilyScored
        ? etsFamilyHorizonErrors.reduce((sum, error) => sum + error, 0) /
          etsFamilyOrigins
        : null,
      runRateHorizonMae: etsFamilyScored
        ? etsFamilyRunRateErrors.reduce((sum, error) => sum + Math.abs(error), 0) /
          etsFamilyOrigins
        : null,
      seasonalNaiveHorizonMae: etsFamilyScored
        ? etsFamilySeasonalNaiveErrors.reduce(
            (sum, error) => sum + Math.abs(error),
            0,
          ) / etsFamilyOrigins
        : null,
      selectedModels: diagnosticForecastCandidates
        .filter((model) => etsSelectedModels.has(model))
        .map((model) => ({ model, origins: etsSelectedModels.get(model)! })),
      selectionsByOrigin: etsSelectionsByOrigin,
      status: etsFamilyOrigins === 0
        ? "no-eligible-model"
        : etsFamilyScored
          ? "scored"
          : "too-few-origins",
    },
    orderQuantity: null,
  };
}
