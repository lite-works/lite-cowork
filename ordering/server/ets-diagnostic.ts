import type { ForecastDateContext } from "../src/domain.js";

export interface EtsParams {
  alpha: number;
  beta: number;
  gamma: number;
  phi: number;
}

const dayMilliseconds = 86_400_000;

function checkedTimestamp(date: string): number {
  const timestamp = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date)
    throw new Error("ETS calendar dates must be valid ISO calendar days.");
  return timestamp;
}

function isLeapDay(date: string): boolean {
  return date.slice(5) === "02-29";
}

function dateAfter(date: string, days: number): string {
  return new Date(checkedTimestamp(date) + days * dayMilliseconds).toISOString().slice(0, 10);
}

function retainedSlotOffset(startDate: string, targetDate: string): number {
  let currentDate = startDate;
  let offset = 0;
  while (currentDate < targetDate) {
    if (!isLeapDay(currentDate)) offset += 1;
    currentDate = dateAfter(currentDate, 1);
  }
  return offset % 365;
}

function annualSeasonalForecast(
  level: number,
  trend: number,
  seasonal: number[],
  fittedValues: number[],
  calendar: ForecastDateContext,
  horizonDays: number,
  phi: number,
): number[] {
  const n = fittedValues.length;
  const firstRetainedDate = calendar.trainingDates.find((date) => !isLeapDay(date));
  if (!firstRetainedDate)
    throw new Error("ETS annual calendar history contains no non-leap dates.");
  let dampedTrendSum = 0;
  let dampedTrend = trend;
  let retainedSteps = 0;
  return Array.from({ length: horizonDays }, (_, step) => {
    const targetDate = dateAfter(calendar.forecastStartDate, step);
    const leapDay = isLeapDay(targetDate);
    if (!leapDay) {
      dampedTrend *= phi;
      dampedTrendSum += dampedTrend;
      retainedSteps += 1;
    }
    const seasonalPosition = ((n - 1 + retainedSteps) % seasonal.length + seasonal.length) % seasonal.length;
    const season = leapDay
      ? (seasonal[retainedSlotOffset(firstRetainedDate, `${targetDate.slice(0, 4)}-02-28`)] +
        seasonal[retainedSlotOffset(firstRetainedDate, `${targetDate.slice(0, 4)}-03-01`)]) / 2
      : seasonal[seasonalPosition];
    return Math.max(0, level + dampedTrendSum + season);
  });
}

function validateAnnualCalendar(calendar: ForecastDateContext, valueCount: number): void {
  const trainingDates = calendar.trainingDates;
  if (trainingDates.length !== valueCount)
    throw new Error("ETS calendar dates must match daily training demand.");
  for (let index = 0; index < trainingDates.length; index += 1) {
    const timestamp = checkedTimestamp(trainingDates[index]);
    if (index > 0 && timestamp - checkedTimestamp(trainingDates[index - 1]) !== dayMilliseconds)
      throw new Error("ETS calendar training dates must be contiguous.");
  }
  checkedTimestamp(calendar.forecastStartDate);
  if (trainingDates.length === 0 || calendar.forecastStartDate !== dateAfter(trainingDates[trainingDates.length - 1], 1))
    throw new Error("ETS calendar forecast must begin the day after training history.");
}

/** Deterministic additive seasonal Holt-Winters forecast with a damped trend. */
export function forecastDampedAdditiveSeasonalEts(
  values: number[],
  horizonDays: number,
  seasonalPeriodDays: number,
  params: EtsParams,
  calendar?: ForecastDateContext,
): number[] {
  if (!Array.isArray(values) || values.length === 0)
    throw new Error("Forecast training demand must be non-empty daily values.");
  for (const value of values)
    if (!Number.isFinite(value) || value < 0)
      throw new Error("Forecast training demand must be non-negative daily values.");
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90)
    throw new Error("Forecast horizon must be an integer from 1 to 90 days.");
  if (![7, 365].includes(seasonalPeriodDays))
    throw new Error("Seasonal period must be 7 or 365 days.");

  const annualCalendar = seasonalPeriodDays === 365 && calendar !== undefined;
  let fittedValues = values;
  if (annualCalendar) {
    validateAnnualCalendar(calendar, values.length);
    fittedValues = values.filter((_, index) => !isLeapDay(calendar.trainingDates[index]));
  }

  const m = seasonalPeriodDays;
  const n = fittedValues.length;
  if (n < 2 * m)
    throw new Error(annualCalendar
      ? "Annual calendar ETS needs at least 730 non-leap training days."
      : `ETS needs at least ${2 * m} complete training days.`);
  const { alpha, beta, gamma, phi } = params;
  for (const [name, value] of Object.entries({ alpha, beta, gamma, phi }))
    if (!Number.isFinite(value) || value <= 0 || value >= 1)
      throw new Error(`ETS ${name} must be strictly between 0 and 1.`);

  let firstCycleTotal = 0;
  let secondCycleTotal = 0;
  for (let i = 0; i < m; i += 1) {
    firstCycleTotal += fittedValues[i];
    secondCycleTotal += fittedValues[m + i];
  }
  const firstCycleMean = firstCycleTotal / m;
  const secondCycleMean = secondCycleTotal / m;
  const initialTrend = (secondCycleMean - firstCycleMean) / m;
  const midpoint = (m - 1) / 2;
  let level = firstCycleMean + initialTrend * midpoint;
  let trend = initialTrend;
  const seasonal = Array.from(
    { length: m },
    (_, i) => fittedValues[i] - (firstCycleMean + initialTrend * (i - midpoint)),
  );

  // The first cycle initializes seasonality; recurse through the second cycle.
  for (let t = m; t < n; t += 1) {
    const priorSeason = seasonal[t % m];
    const newLevel =
      alpha * (fittedValues[t] - priorSeason) +
      (1 - alpha) * (level + phi * trend);
    const newTrend =
      beta * (newLevel - level) + (1 - beta) * phi * trend;
    const newSeason =
      gamma * (fittedValues[t] - level - phi * trend) +
      (1 - gamma) * priorSeason;
    level = newLevel;
    trend = newTrend;
    seasonal[t % m] = newSeason;
  }

  let dampedTrendSum = 0;
  let dampedTrend = trend;
  if (annualCalendar)
    return annualSeasonalForecast(level, trend, seasonal, fittedValues, calendar, horizonDays, phi);
  return Array.from({ length: horizonDays }, (_, step) => {
    dampedTrend *= phi;
    dampedTrendSum += dampedTrend;
    return Math.max(0, level + dampedTrendSum + seasonal[(n + step) % m]);
  });
}
