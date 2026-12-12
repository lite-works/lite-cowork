import { randomUUID } from "node:crypto";
import {
  type Dataset,
  type Stock,
  type Price,
  demoStores,
} from "../src/domain.js";
const products = [
  ["100101", "Prairie Creek Lager", "Beer", "6 × 355 mL", 24, 42, 224, 5],
  ["100102", "Juniper Ridge Dry Gin", "Spirits", "750 mL", 12, 10, 57, 3],
  ["100103", "North Shore Pinot Noir", "Wine", "750 mL", 12, 17, 99, 7],
  ["100104", "Canyon Gold Whisky", "Spirits", "750 mL", 12, 28, 153, 3],
  ["100105", "Orchard Road Cider", "Cider", "4 × 355 mL", 6, 24, 132, 3],
  ["100106", "Summit Trail IPA", "Beer", "4 × 473 mL", 6, 36, 201, 4],
  ["100107", "Copper Bay Vodka", "Spirits", "750 mL", 12, 20, 114, 1],
  ["100108", "Meadow Rosé", "Wine", "750 mL", 12, 7, 42, 22],
  ["100109", "Alta Blanco Tequila", "Spirits", "750 mL", 6, 19, 108, 2],
  ["100110", "Stonebridge Cabernet", "Wine", "750 mL", 12, 22, 126, 70],
  ["100111", "Wild River Seltzer", "Coolers", "12 × 355 mL", 2, 31, 173, 3],
  ["100112", "Evergreen Sauvignon", "Wine", "750 mL", 12, 15, 86, 3],
  ["100113", "Nightfall Stout", "Beer", "4 × 473 mL", 6, 16, 89, 4],
  ["100114", "Maple Reserve Rye", "Spirits", "750 mL", 12, 12, 67, 5],
  ["100115", "Coastal Citrus RTD", "Coolers", "6 × 355 mL", 4, 26, 146, 7],
  ["100116", "Cedar Valley Merlot", "Wine", "750 mL", 12, 11, 62, 5],
  ["100117", "Glacier Light Lager", "Beer", "15 × 355 mL", 1, 29, 162, 8],
  ["100118", "Silver Lake Rum", "Spirits", "750 mL", 12, 9, 49, 2],
  ["100119", "Fireside Bourbon", "Spirits", "750 mL", 6, 8, 46, 1],
  ["100120", "Golden Hour Prosecco", "Wine", "750 mL", 6, 21, 122, 4],
  ["100121", "Briar Patch Liqueur", "Spirits", "750 mL", 6, 5, 28, 8],
  ["100122", "Alpine Amber Ale", "Beer", "6 × 355 mL", 4, 24, 137, 6],
  ["100123", "Daybreak Moscato", "Wine", "750 mL", 12, 6, 35, 3],
  ["100124", "Stillwater Soda Mix", "Coolers", "8 × 355 mL", 3, 18, 105, 6],
] as const;
export function demoDataset(
  today = new Date().toISOString().slice(0, 10),
): Dataset {
  const after = (days: number) =>
    new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  const stocks: Stock[] = products.flatMap((p, i) =>
    demoStores.map((store, s) => ({
      sku: p[0],
      name: `${p[1]} · ${p[3]}`,
      category: p[2],
      store,
      onHand:
        s === 0
          ? p[7]
          : s === 1
            ? Math.round(p[5] * 3.6)
            : Math.round(p[5] * 0.9),
      inTransit: s === 0 && i % 7 === 0 ? 12 : 0,
      sales14: s === 0 ? p[5] : Math.round(p[5] * (s === 1 ? 0.55 : 0.8)),
      sales90: s === 0 ? p[6] : Math.round(p[6] * (s === 1 ? 0.55 : 0.8)),
      casePack: i === 6 && s === 0 ? null : p[4],
      moq: i % 5 === 0 ? 2 : 1,
      increment: i % 6 === 0 ? 2 : 1,
      asOf: i === 22 && s === 0 ? after(-18) : today,
    })),
  );
  const current: Price[] = products.map((p, i) => ({
    sku: p[0],
    price: Math.round((p[2] === "Spirits" ? 22 : 9) + i * 0.7),
    promo: i === 3 ? 19 : null,
    start: i === 3 ? after(-3) : null,
    end: i === 3 ? after(10) : null,
    asOf: today,
  }));
  const future: Price[] = products
    .filter((_, i) => [0, 1, 4, 8, 11, 19].includes(i))
    .map((p, i) => ({
      sku: p[0],
      price: current.find((c) => c.sku === p[0])!.price,
      promo: current.find((c) => c.sku === p[0])!.price - 2 - i * 0.25,
      start: i === 2 ? null : after(7),
      end: i === 2 ? null : after(20),
      asOf: today,
    }));
  return {
    id: randomUUID(),
    synthetic: true,
    stocks,
    current,
    future,
    history: [],
    sources: [
      {
        name: "SYNTHETIC_Reorder_Riverbend.csv",
        kind: "reorder",
        rows: 24,
        uploadedAt: new Date().toISOString(),
      },
      {
        name: "SYNTHETIC_Other_Stores.csv",
        kind: "reference",
        rows: 48,
        uploadedAt: new Date().toISOString(),
      },
      {
        name: "SYNTHETIC_Current_Prices.csv",
        kind: "current",
        rows: 24,
        uploadedAt: new Date().toISOString(),
      },
      {
        name: "SYNTHETIC_Future_Prices.csv",
        kind: "future",
        rows: 6,
        uploadedAt: new Date().toISOString(),
      },
    ],
    warnings: [
      "Synthetic fixture: Copper Bay is missing case pack, Daybreak has stale inventory and Orchard Road has unconfirmed promotion dates. All brands, sales and prices are invented.",
    ],
  };
}
