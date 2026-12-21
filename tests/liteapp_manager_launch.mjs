import assert from "node:assert/strict";
import test from "node:test";
import { readLiteAppLaunchLocation } from "../web/src/liteAppLaunch.ts";

test("reads launch ticket from query and removes it while preserving Core bootstrap", () => {
  const result = readLiteAppLaunchLocation(
    "http://127.0.0.1:17841/api/desktop?liteapps=1&launch=one-use%20ticket#local=bootstrap-token",
  );
  assert.equal(result.ticket, "one-use ticket");
  assert.equal(result.localToken, "bootstrap-token");
  assert.equal(result.cleanLocation, "/api/desktop?liteapps=1#local=bootstrap-token");
  assert.equal(result.cleanLocation.includes("launch="), false);
});
