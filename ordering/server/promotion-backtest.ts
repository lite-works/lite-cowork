import type {
  DemandObservation,
  PromotionErrorMetrics,
  PromotionEventExclusionReason,
  PromotionSeriesDiagnostic,
} from "../src/domain.js";

const cleanHistoryDays = 28;
const dayMilliseconds = 86_400_000;

interface Campaign {
  startIndex: number;
  endIndex: number;
}

interface ErrorAccumulator {
  absolute: number;
  signed: number;
  days: number;
}

function dayNumber(date: string): number {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== date
  ) {
    throw new Error("Promotion diagnostics require valid ISO calendar dates.");
  }
  return parsed.getTime() / dayMilliseconds;
}

function countError(
  accumulator: ErrorAccumulator,
  forecast: number,
  actual: number,
): void {
  const error = forecast - actual;
  accumulator.absolute += Math.abs(error);
  accumulator.signed += error;
  accumulator.days += 1;
}

function summarizeErrors(
  accumulator: ErrorAccumulator,
): PromotionErrorMetrics | null {
  return accumulator.days === 0
    ? null
    : {
        maePerDay: accumulator.absolute / accumulator.days,
        biasPerDay: accumulator.signed / accumulator.days,
      };
}

/**
 * Compare a frozen pre-campaign clean run rate with a caller-provided generic
 * uplift on complete, observed promotion campaigns. This is descriptive only:
 * it neither estimates a causal effect nor feeds an order quantity.
 */
export function backtestPromotionEvents(
  observations: DemandObservation[],
  genericUpliftFactor: number,
): PromotionSeriesDiagnostic {
  if (
    !Number.isFinite(genericUpliftFactor) ||
    genericUpliftFactor < 1 ||
    genericUpliftFactor > 3
  ) {
    throw new Error("Generic promotion uplift must be from 1 to 3.");
  }
  if (observations.length > 100_000) {
    throw new Error("Promotion diagnostics support at most 100,000 history rows.");
  }

  const sorted = [...observations].sort((a, b) => a.date.localeCompare(b.date));
  const identity = sorted[0];
  if (
    identity &&
    sorted.some((row) => row.store !== identity.store || row.sku !== identity.sku)
  ) {
    throw new Error(
      "Promotion diagnostics require a single store and SKU identity.",
    );
  }
  const byDate = new Map<string, DemandObservation>();
  const days = sorted.map((row) => {
    const ordinal = dayNumber(row.date);
    if (byDate.has(row.date))
      throw new Error(`Promotion diagnostics received duplicate date ${row.date}.`);
    if (!Number.isFinite(row.unitsSold) || row.unitsSold < 0)
      throw new Error("Promotion diagnostics require finite non-negative sales.");
    if (
      (row.stockout !== true && row.stockout !== false && row.stockout !== null) ||
      (row.promotion !== true &&
        row.promotion !== false &&
        row.promotion !== null)
    ) {
      throw new Error("Promotion diagnostics require explicit nullable flags.");
    }
    byDate.set(row.date, row);
    return { row, ordinal };
  });

  const campaigns: Campaign[] = [];
  for (let index = 0; index < days.length; ) {
    if (days[index].row.promotion !== true) {
      index += 1;
      continue;
    }
    const startIndex = index;
    let endIndex = index;
    while (
      endIndex + 1 < days.length &&
      days[endIndex + 1].ordinal === days[endIndex].ordinal + 1 &&
      days[endIndex + 1].row.promotion === true
    ) {
      endIndex += 1;
    }
    campaigns.push({ startIndex, endIndex });
    index = endIndex + 1;
  }

  const excludedByReason: Record<PromotionEventExclusionReason, number> = {
    "censored-campaign-boundary": 0,
    "unclean-campaign-days": 0,
    "insufficient-clean-prehistory": 0,
  };
  let completeEvents = 0;
  let eligibleEvents = 0;
  let scoredEventDays = 0;
  let weightedBaselineUnits = 0;
  const baselineErrors: ErrorAccumulator = { absolute: 0, signed: 0, days: 0 };
  const upliftErrors: ErrorAccumulator = { absolute: 0, signed: 0, days: 0 };

  for (const campaign of campaigns) {
    const first = days[campaign.startIndex];
    const last = days[campaign.endIndex];
    const before = byDate.get(
      new Date((first.ordinal - 1) * dayMilliseconds).toISOString().slice(0, 10),
    );
    const after = byDate.get(
      new Date((last.ordinal + 1) * dayMilliseconds).toISOString().slice(0, 10),
    );
    if (before?.promotion !== false || after?.promotion !== false) {
      excludedByReason["censored-campaign-boundary"] += 1;
      continue;
    }
    completeEvents += 1;

    const event = days.slice(campaign.startIndex, campaign.endIndex + 1);
    if (
      event.some(
        ({ row }) => row.promotion !== true || row.stockout !== false,
      )
    ) {
      excludedByReason["unclean-campaign-days"] += 1;
      continue;
    }

    const prehistory: DemandObservation[] = [];
    for (let offset = cleanHistoryDays; offset >= 1; offset -= 1) {
      const date = new Date(
        (first.ordinal - offset) * dayMilliseconds,
      )
        .toISOString()
        .slice(0, 10);
      const row = byDate.get(date);
      if (!row || row.stockout !== false || row.promotion !== false) break;
      prehistory.push(row);
    }
    if (prehistory.length !== cleanHistoryDays) {
      excludedByReason["insufficient-clean-prehistory"] += 1;
      continue;
    }

    eligibleEvents += 1;
    const baseline =
      prehistory.reduce((total, row) => total + row.unitsSold, 0) /
      cleanHistoryDays;
    for (const { row } of event) {
      countError(baselineErrors, baseline, row.unitsSold);
      countError(upliftErrors, baseline * genericUpliftFactor, row.unitsSold);
      weightedBaselineUnits += baseline;
      scoredEventDays += 1;
    }
  }

  const noUplift = summarizeErrors(baselineErrors);
  const genericUplift = summarizeErrors(upliftErrors);
  const promotionDays = sorted.filter((row) => row.promotion === true).length;
  return {
    store: sorted[0]?.store ?? observations[0]?.store ?? "",
    sku: sorted[0]?.sku ?? observations[0]?.sku ?? "",
    historyDays: sorted.length,
    promotionDays,
    candidateEvents: campaigns.length,
    completeEvents,
    eligibleEvents,
    excludedEvents: campaigns.length - eligibleEvents,
    excludedByReason,
    scoredEventDays,
    meanPreEventUnitsPerDay:
      scoredEventDays > 0 ? weightedBaselineUnits / scoredEventDays : null,
    noUplift,
    genericUplift,
    genericUpliftFactor,
    maeDifference:
      noUplift && genericUplift
        ? genericUplift.maePerDay - noUplift.maePerDay
        : null,
    status:
      promotionDays === 0
        ? "no-promotion-days"
        : campaigns.length === 0 || completeEvents === 0
          ? "no-complete-events"
          : eligibleEvents === 0
            ? "no-scoreable-events"
            : "scored",
  };
}
