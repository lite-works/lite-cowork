import assert from "node:assert/strict";
import test from "node:test";
import { Catalog, create } from "../src/catalog";
import { claims, approvable, copy, invalidate, report, status } from "../src/review";
import sample from "../sample.json";

test("Only complete revisions can be read and exported", async () => {
  const db = new Map<string, unknown>();
  let fail = false;
  const bridge = {
    get: async <T>(key: string) => structuredClone(db.get(key) ?? null) as T | null,
    set: async (key: string, v: unknown) => {
      if (fail && key === "catalog:v1") throw new Error("disk full");
      db.set(key, structuredClone(v));
    },
  };
  const catalog = new Catalog(bridge);
  const data = create({ ...sample, language: "en" });
  assert.equal(status(data), "incomplete");
  assert.throws(() => copy(data));
  data.listing.title = data.listing.title.replace("2 L", "1 L");
  assert.equal(status(data), "pending");
  assert.equal(approvable(data), false);
  for (const claim of claims(data.listing)) data.review.links[claim.id] = "source-6";
  assert.equal(approvable(data), true);
  data.review.approvedAt = new Date().toISOString();
  const first = await catalog.save(data, status(data));
  data.revision = first.revision;
  assert.ok(report(data, "zh-CN").body.startsWith(copy(data)));
  const approved = copy(data);
  data.facts.source += "\nRevised sheet";
  invalidate(data);
  assert.throws(() => report(data, "en"));
  fail = true;
  await assert.rejects(() => catalog.save(data, status(data)), /disk full/);
  const restart = new Catalog(bridge);
  await restart.open();
  assert.equal(copy((await restart.read(restart.heads[0])).record), approved);
  fail = false;
  const second = await catalog.save(data, status(data));
  await restart.open();
  const { record, previous } = await restart.read(restart.heads[0]);
  assert.equal(second.revision, 2);
  assert.equal(previous?.token, first.token);
  assert.equal(record.facts.source, data.facts.source);
  assert.throws(() => copy(record));
  assert.equal(copy((await restart.read(first)).record), approved);
});
