import assert from "node:assert/strict";
import { canEditOriginalRequest } from "./src/missingSourceRecovery.ts";

const missingFile = {
  status: "error",
  intent: "work",
  error: "找不到指定的工作区文件，请检查文件名后重试。",
};

assert.equal(canEditOriginalRequest(missingFile, false), true);
assert.equal(canEditOriginalRequest(missingFile, true), false);
assert.equal(canEditOriginalRequest({ ...missingFile, status: "done" }, false), false);
assert.equal(canEditOriginalRequest({ ...missingFile, status: "applied" }, false), false);
assert.equal(canEditOriginalRequest({ ...missingFile, status: "rejected" }, false), false);
assert.equal(canEditOriginalRequest({ ...missingFile, intent: "ask" }, false), false);
assert.equal(canEditOriginalRequest({ ...missingFile, chatOnly: true }, false), false);
assert.equal(canEditOriginalRequest({ ...missingFile, error: "找不到指定的工作区文件，请选择另一个文件。" }, false), false);
assert.equal(
  canEditOriginalRequest({ ...missingFile, error: "Configure the AI service in Settings on this PC." }, false),
  false,
);

console.log("missing-source recovery eligibility: 8 assertions passed");
