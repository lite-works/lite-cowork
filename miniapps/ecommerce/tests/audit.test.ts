import assert from "node:assert/strict";
import { test } from "node:test";
import { audit, evidence, supportsNumbers } from "../src/audit";
import type { Facts, Listing } from "../src/types";

const facts = (overrides: Partial<Facts> = {}): Facts => ({
  sku: "A-1",
  name: "Bottle",
  brand: "Acme",
  category: "Drinkware",
  specs: "Capacity: 1 L; weight: 500 g; size 20 cm; pack of 2 pcs; $12.00 CAD.",
  material: "steel",
  packaging: "box",
  price: "$12.00 CAD",
  source: "Vendor sheet\nVerified listing",
  ...overrides,
});
const listing = (overrides: Partial<Listing> = {}): Listing => ({
  title: "Acme Bottle 1 L",
  bullets: "500 g stainless steel",
  description: "20 cm tall, 2 pcs for $12.00 CAD.",
  ...overrides,
});

test("finds a bilingual capacity conflict and offers one exact source replacement", () => {
  const result = audit(facts(), listing({ title: "Acme Bottle 2 L" }), "en");
  assert.deepEqual(
    result
      .filter((issue) => issue.kind === "conflict")
      .map(({ quote, replacement, evidenceId }) => ({ quote, replacement, evidenceId })),
    [{ quote: "2 L", replacement: "1 L", evidenceId: "specs" }],
  );
  const zh = audit(facts(), listing({ title: "容量 2 升" }), "zh-CN");
  assert.match(zh.find((issue) => issue.kind === "conflict")?.message ?? "", /冲突/);
});

test("accepts equivalent SI conversions in both languages", () => {
  const en = audit(
    facts({ specs: "Capacity 1 L, weight 1 kg, size 2 m" }),
    listing({ title: "Bottle 1000 ml", bullets: "1000 g, 200 cm", description: "Capacity 1000 mL" }),
    "en",
  );
  assert.equal(en.filter((issue) => ["unknown", "conflict"].includes(issue.kind)).length, 0);
  const zh = audit(
    facts({ specs: "容量 1 升，重量 1 千克，长度 2 米" }),
    listing({ title: "容量 1000 毫升", bullets: "重量 1000 克", description: "长 200 厘米" }),
    "zh-CN",
  );
  assert.equal(zh.filter((issue) => ["unknown", "conflict"].includes(issue.kind)).length, 0);
  const mg = audit(
    facts({ specs: "weight 1 g; capacity 1 L" }),
    listing({ title: "Bottle 1 L", bullets: "1000 mg", description: "Steel bottle" }),
    "en",
  );
  assert.equal(
    mg.some((issue) => issue.kind === "unknown" || issue.kind === "conflict"),
    false,
  );
});

test("marks unsupported capacity, count, dimension, weight and price as unknown", () => {
  const result = audit(
    facts({ specs: "" }),
    listing({ title: "Bottle 750 ml", bullets: "1 kg, 3 pcs and 25 cm", description: "Only $19.00 CAD" }),
    "en",
  );
  const unknown = result.filter((issue) => issue.kind === "unknown");
  assert.equal(unknown.length, 4);
  assert.ok(unknown.every((issue) => issue.blocking));
  assert.equal(result.filter((issue) => issue.kind === "conflict").length, 1); // unsupported price differs from the recorded price
});

test("reports missing approval inputs but ignores unclaimed dimensions", () => {
  const missing = audit(
    facts({ sku: "", name: "", source: "", specs: "" }),
    listing({ title: "", bullets: "", description: "" }),
    "en",
  );
  assert.equal(missing.filter((issue) => issue.kind === "missing" && issue.blocking).length, 6);
  const clean = audit(
    facts({ specs: "Capacity 1 L" }),
    listing({ title: "Bottle 1 L", bullets: "Steel", description: "A water bottle" }),
    "en",
  );
  assert.equal(
    clean.some((issue) => issue.kind === "unknown" || issue.kind === "conflict"),
    false,
  );
  assert.equal(clean.find((issue) => issue.id === "missing-dimensions")?.blocking, false);
});

test("creates stable source line evidence and keeps injected text inert", () => {
  const items = evidence(facts({ source: " first\n\n second " }), "en");
  assert.deepEqual(
    items.filter((item) => item.id.startsWith("source-")).map((item) => [item.id, item.text]),
    [
      ["source-1", "first"],
      ["source-2", "second"],
    ],
  );
  const hostile = facts({ specs: '<script>fetch("https://invalid")</script> 1 L' });
  const result = audit(hostile, listing({ title: "Bottle 1 L" }), "en");
  assert.equal(
    result.some((issue) => /script/i.test(issue.message)),
    false,
  );
});

test("checks selected numeric evidence, structured values, currencies and unsupported promises", () => {
  assert.equal(supportsNumbers("1000 milliliters", "1 L"), true);
  assert.equal(supportsNumbers("2 L", "Stainless steel"), false);
  assert.equal(supportsNumbers("USD 12", "$12.00 CAD"), false);
  const result = audit(
    facts({ source: "Old capacity 2 L" }),
    listing({ title: "2 L waterproof bottle", description: "防水 USD 12" }),
    "en",
  );
  for (const q of ["2 L", "USD 12", "防水", "waterproof"])
    assert.ok(result.some((i) => i.blocking && i.quote === q));
});
