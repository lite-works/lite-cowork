export interface DatedSupplyReceipt {
  dayIndex: number;
  units: number;
}

export interface InboundProjection {
  forecastUnits: number;
  scheduledReceiptUnits: number;
  preOrderArrivalShortageUnits: number;
  requiredOrderUnits: number;
}

/** Projects time-phased existing supply and the earliest arrival of a new order. */
export function projectInboundSupply(
  onHand: number,
  dailyForecast: number[],
  leadDays: number,
  receipts: DatedSupplyReceipt[],
): InboundProjection {
  if (!Number.isFinite(onHand) || onHand < 0)
    throw new Error("On-hand units must be a nonnegative finite number.");
  if (!Array.isArray(dailyForecast) || dailyForecast.length < 1 || dailyForecast.length > 90)
    throw new Error("Forecast horizon must contain from 1 to 90 days.");
  if (!dailyForecast.every((units) => Number.isFinite(units) && units >= 0))
    throw new Error("Forecast demand must contain only nonnegative finite units.");
  if (!Number.isInteger(leadDays) || leadDays < 0 || leadDays > dailyForecast.length)
    throw new Error("Order lead days must fall within the forecast horizon.");
  if (!Array.isArray(receipts)) throw new Error("Dated receipts must be an array.");

  const receiptsByDay = new Array<number>(dailyForecast.length).fill(0);
  let scheduledReceiptUnits = 0;
  for (const receipt of receipts) {
    if (!Number.isInteger(receipt.dayIndex) || receipt.dayIndex < 0 || receipt.dayIndex >= dailyForecast.length)
      throw new Error("A dated receipt falls outside the forecast horizon.");
    if (!Number.isFinite(receipt.units) || receipt.units <= 0)
      throw new Error("Receipt units must be positive and finite.");
    receiptsByDay[receipt.dayIndex] += receipt.units;
    scheduledReceiptUnits += receipt.units;
  }

  let cumulativeDemand = 0;
  let cumulativeReceipts = 0;
  let preOrderArrivalShortageUnits = 0;
  let requiredOrderUnits = 0;
  // Forecast index 0 is tomorrow, so a lead of one day arrives at index 0.
  const orderArrivalDayIndex = Math.max(0, leadDays - 1);
  for (let day = 0; day < dailyForecast.length; day += 1) {
    cumulativeDemand += dailyForecast[day];
    cumulativeReceipts += receiptsByDay[day];
    const deficit = Math.max(0, cumulativeDemand - onHand - cumulativeReceipts);
    if (day < orderArrivalDayIndex)
      preOrderArrivalShortageUnits = Math.max(preOrderArrivalShortageUnits, deficit);
    else
      requiredOrderUnits = Math.max(requiredOrderUnits, deficit);
  }

  return {
    forecastUnits: dailyForecast.reduce((total, units) => total + units, 0),
    scheduledReceiptUnits,
    preOrderArrivalShortageUnits,
    requiredOrderUnits,
  };
}
