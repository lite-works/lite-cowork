import assert from "node:assert/strict";
import {
  defaultProviderConfig,
  destinationOf,
  enginesForProvider,
  normalizeProviderConfig,
  submittedConfig,
} from "../src/provider.ts";

const fresh = defaultProviderConfig();
assert.equal(fresh.provider, "badlandslabs");
assert.equal(fresh.baseUrl, "https://api.badlandslabs.com/v1");
assert.equal(fresh.model, "badlands/auto");
assert.equal(fresh.protocol, "");
assert.equal(fresh.auth, "bearer");
assert.equal(fresh.noAuth, false);
assert.deepEqual(enginesForProvider(fresh.provider), ["claude", "codex"]);

const submitted = submittedConfig({
  ...fresh,
  baseUrl: "https://api.badlandslabs.com.attacker.example/v1",
  protocol: "messages",
  auth: "x-api-key",
  noAuth: true,
});
assert.equal(submitted.baseUrl, "https://api.badlandslabs.com/v1");
assert.equal(submitted.protocol, "");
assert.equal(submitted.auth, "bearer");
assert.equal(submitted.noAuth, false);

assert.equal(
  normalizeProviderConfig({ provider: "badlandslabs", baseUrl: "http://spoof.invalid", model: "" }).baseUrl,
  "https://api.badlandslabs.com/v1",
);
assert.equal(normalizeProviderConfig({}).provider, "openrouter");
assert.notEqual(destinationOf(fresh), destinationOf(normalizeProviderConfig({})));

console.log("provider config defaults, fixed endpoint, engines and legacy fallback passed");
