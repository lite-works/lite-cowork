import type {
  DemandObservation,
  ForecastHistoryCoverage,
  ForecastHistoryCoverageRow,
  Stock,
} from "../src/domain.js";

const maximumVisibleNoHistoryRows = 50;

/** Reports current inventory SKUs with no dated demand rows for the selected store.
 * This is a coverage audit only; it does not infer zero demand or suggest quantities.
 */
export function summarizeForecastHistoryCoverage(
  store: string,
  history: DemandObservation[],
  stocks: Stock[],
): ForecastHistoryCoverage {
  return summarizeForecastHistoryCoverageSkus(
    store,
    history.filter((row) => row.store === store).map((row) => row.sku),
    stocks,
  );
}

export function summarizeForecastHistoryCoverageSkus(
  store: string,
  historySkus: Iterable<string>,
  stocks: Stock[],
): ForecastHistoryCoverage {
  const storeHistorySkus = new Set(historySkus);
  const inventoryBySku = new Map<string, Stock[]>();
  for (const stock of stocks) {
    if (stock.store !== store) continue;
    const rows = inventoryBySku.get(stock.sku) ?? [];
    rows.push(stock);
    inventoryBySku.set(stock.sku, rows);
  }

  const noHistoryRows: ForecastHistoryCoverageRow[] = [...inventoryBySku]
    .filter(([sku]) => !storeHistorySkus.has(sku))
    .map(([sku, rows]) => {
      const stock = rows[0];
      return {
        sku,
        name: stock.name,
        category: stock.category,
        onHand: rows.length === 1 ? stock.onHand : null,
        inTransit: rows.length === 1 ? stock.inTransit : null,
        inventoryAsOf: rows.length === 1 ? stock.asOf : null,
        inventoryRowCount: rows.length,
        inventoryStatus: rows.length === 1
          ? "single-row" as const
          : "multiple-rows" as const,
        status: "no-recorded-sales-history" as const,
      };
    })
    .sort((a, b) => a.sku.localeCompare(b.sku));
  const visibleRows = noHistoryRows.slice(0, maximumVisibleNoHistoryRows);

  return {
    inventorySkuCount: inventoryBySku.size,
    historySkuCount: [...inventoryBySku.keys()].filter((sku) =>
      storeHistorySkus.has(sku),
    ).length,
    noHistorySkuCount: noHistoryRows.length,
    shownNoHistorySkuCount: visibleRows.length,
    rowsTruncated: noHistoryRows.length > visibleRows.length,
    noHistoryRows: visibleRows,
  };
}
