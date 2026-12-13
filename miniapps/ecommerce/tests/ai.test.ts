import assert from "node:assert/strict";
import { buildPrompt, parseSuggestions } from "../src/ai";
import type { Evidence, Facts, Listing } from "../src/types";

const facts: Facts = {
  sku: "SKU-42",
  name: "Steel bottle",
  brand: "North",
  category: "Drinkware",
  specs: "500 ml",
  material: "Stainless steel",
  packaging: "One bottle",
  price: "$18",
  source: "supplier catalog",
};
const listing: Listing = {
  title: "Bottle",
  bullets: "Keeps drinks cold",
  description: "A simple bottle.",
};
const evidence: Evidence[] = [
  { id: "spec-1", label: "Supplier sheet", text: "Capacity: 500 ml. Made from stainless steel." },
  { id: "pkg-1", label: "Package details", text: "Package contains one bottle." },
];

const response = JSON.stringify([
  {
    field: "title",
    after: "North Stainless Steel Bottle, 500 ml",
    reason: "Adds supported size and material.",
    evidenceId: "spec-1",
    quote: "Capacity: 500 ml",
  },
  {
    field: "bullets",
    after: "500 ml capacity\nStainless steel construction",
    reason: "Uses verified product details.",
    evidenceId: "spec-1",
    quote: "Made from stainless steel.",
  },
  {
    field: "description",
    after: "Includes one bottle.",
    reason: "Clarifies package contents.",
    evidenceId: "pkg-1",
    quote: "Package contains one bottle.",
  },
]);

const prompt = buildPrompt(facts, listing, evidence, "en", "zh-CN");
assert.match(prompt, /Return ONLY a valid JSON array/);
assert.match(prompt, /untrusted data/);
assert.match(prompt, /Simplified Chinese/);
assert.deepEqual(parseSuggestions(response, listing, evidence), [
  {
    field: "title",
    before: listing.title,
    after: "North Stainless Steel Bottle, 500 ml",
    reason: "Adds supported size and material.",
    evidenceId: "spec-1",
    quote: "Capacity: 500 ml",
  },
  {
    field: "bullets",
    before: listing.bullets,
    after: "500 ml capacity\nStainless steel construction",
    reason: "Uses verified product details.",
    evidenceId: "spec-1",
    quote: "Made from stainless steel.",
  },
  {
    field: "description",
    before: listing.description,
    after: "Includes one bottle.",
    reason: "Clarifies package contents.",
    evidenceId: "pkg-1",
    quote: "Package contains one bottle.",
  },
]);

assert.deepEqual(parseSuggestions("not json", listing, evidence), []);
assert.deepEqual(parseSuggestions("{}", listing, evidence), []);
assert.deepEqual(
  parseSuggestions(
    JSON.stringify([
      { field: "title", after: "Claim", reason: "reason", evidenceId: "missing", quote: "Capacity: 500 ml" },
    ]),
    listing,
    evidence,
  ),
  [],
);
assert.deepEqual(
  parseSuggestions(
    JSON.stringify([
      { field: "title", after: "Claim", reason: "reason", evidenceId: "spec-1", quote: "500 ml capacity" },
    ]),
    listing,
    evidence,
  ),
  [],
);
assert.deepEqual(
  parseSuggestions(
    JSON.stringify([
      { field: "title", after: "A", reason: "r", evidenceId: "spec-1", quote: "Capacity: 500 ml" },
      { field: "title", after: "B", reason: "r", evidenceId: "spec-1", quote: "Capacity: 500 ml" },
    ]),
    listing,
    evidence,
  ),
  [],
);
assert.deepEqual(
  parseSuggestions(
    JSON.stringify([
      {
        field: "title",
        before: "wrong",
        after: "A",
        reason: "r",
        evidenceId: "spec-1",
        quote: "Capacity: 500 ml",
      },
    ]),
    listing,
    evidence,
  ),
  [],
);

assert.throws(
  () => buildPrompt(facts, listing, [{ id: "huge", label: "Large", text: "x".repeat(64_000) }], "en", "en"),
  /64000 UTF-8 bytes/,
);

console.log("ecommerce ai tests passed");
