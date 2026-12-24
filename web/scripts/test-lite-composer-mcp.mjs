import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {assertPromptFits, newsVerificationFailure, newsVerificationFailureLabel, orderingQuantityQuestion, parseGeneratedNewsDraft, parseSnapshotContext, selectedStoryDraftRequest, selectedStoreFromContext, serializeCompleteMCPResult, toolTrace, RESULT_TOO_LONG_EN, RESULT_TOO_LONG_ZH} from "../src/liteComposerMcp.ts";

function restoreTables(value) {
  if (Array.isArray(value)) return value.map(restoreTables);
  if (value && typeof value === "object") {
    if (value.$table && Array.isArray(value.$table.columns) && Array.isArray(value.$table.rows)) {
      return value.$table.rows.map(row => Object.fromEntries(value.$table.columns.map((key, i) => [key, restoreTables(row[i])])));
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restoreTables(item)]));
  }
  return value;
}

assert.equal(orderingQuantityQuestion("解释建议订货量最大的商品"), true);
assert.equal(orderingQuantityQuestion("Summarize this article"), false);
assert.equal(selectedStoryDraftRequest("根据所选素材撰写中文报道"), false);
assert.equal(selectedStoryDraftRequest("根据所选素材撰写中文报道并保存"), true);
assert.equal(selectedStoryDraftRequest("Please draft a news story and save it"), true);
assert.equal(selectedStoryDraftRequest("Can you save this draft?"), false);
assert.equal(selectedStoryDraftRequest("Can you draft this story?"), false);
assert.equal(selectedStoryDraftRequest("列出新闻素材"), false);
assert.equal(selectedStoryDraftRequest("把标题改成简洁版并保存"), true);
assert.equal(selectedStoryDraftRequest("把第二段压缩到三句，保存到原稿"), true);
assert.equal(selectedStoryDraftRequest("把标题改成简洁版，但不要保存"), false);
assert.equal(selectedStoryDraftRequest("只问一下这篇稿件怎么样"), false);
assert.equal(selectedStoryDraftRequest("请起草一篇稿件，但不要写入"), false);
assert.deepEqual(parseGeneratedNewsDraft('{"title":"标题","body":"正文","language":"zh-CN"}',"zh-CN"),{title:"标题",body:"正文",language:"zh-CN"});
for (const value of [
  '{"title":"标题","body":"正文","language":"en"}',
  '{"title":"标题","body":"正文","language":"zh-CN","approved":true}',
  '{"title":" ","body":"正文","language":"zh-CN"}',
  '```json\n{"title":"标题","body":"正文","language":"zh-CN"}\n```',
]) assert.throws(()=>parseGeneratedNewsDraft(value,"zh-CN"));
assert.equal(selectedStoreFromContext(parseSnapshotContext('{"appId":"ordering","filters":{"store":"Riverbend"},"selectedIds":[]}\nCurrent store: Riverbend.')), "Riverbend");
assert.equal(selectedStoreFromContext({filters:{store:"  "}}), undefined);
assert.throws(() => assertPromptFits("x".repeat(56_001), "en"), error => error.message === RESULT_TOO_LONG_EN);
assert.throws(() => assertPromptFits("中".repeat(18_667), "zh"), error => error.message === RESULT_TOO_LONG_ZH);
assert.doesNotThrow(() => assertPromptFits("safe".repeat(100), "en"));
assert.equal(toolTrace("cellar_calculate", JSON.stringify({rows:[{name:"PRIVATE BODY"}]}), "zh"), "已完成 cellar_calculate · 1 行");
assert.equal(toolTrace("cellar_calculate", JSON.stringify({rows:{$table:{columns:["name"],rows:[["PRIVATE BODY"]]}}}), "zh"), "已完成 cellar_calculate · 1 行");
assert.equal(newsVerificationFailure(new Error("MCP_CALL_FAILED: LiteApp MCP subprocess could not start")),"subprocess_not_started");
assert.equal(newsVerificationFailure(new Error("MCP_CALL_FAILED: explicit native confirmation was not granted")),"confirmation_not_granted");
assert.equal(newsVerificationFailure(new Error("MCP_ACCESS_REVOKED")),"access_changed");
assert.equal(newsVerificationFailure(new Error("private source and generated body")),"unknown");
assert.equal(newsVerificationFailureLabel("confirmation_not_granted","zh"),"未获得读取确认");
assert.equal(newsVerificationFailureLabel("response_timeout","en"),"the app did not return a read result");

if (process.argv[2]) {
  const evidence = JSON.parse(await readFile(process.argv[2], "utf8"));
  const original = JSON.parse(evidence.calculate_text);
  const complete = JSON.parse(serializeCompleteMCPResult(evidence.calculate_text));
  assert.deepEqual(restoreTables(complete), original, "compaction must preserve every field and row");
  const rows = original.result.rows;
  const largest = rows.find(row => row.name.includes("Glacier Light Lager"));
  assert.equal(rows.length, 31);
  assert.equal(largest?.cases, 48, "the final product quantity must remain visible");
  assert.ok(JSON.stringify(complete).length < evidence.calculate_text.length, "lossless table encoding should reduce prompt size");
  console.log(JSON.stringify({rows:rows.length, largest:{name:largest.name,cases:largest.cases}, rawChars:evidence.calculate_text.length, compactChars:JSON.stringify(complete).length, completeRoundTrip:true}));
} else {
  console.log("LiteComposer MCP safety checks passed (synthetic input).");
}
