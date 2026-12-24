import assert from "node:assert/strict";
import { miniAppLanguage, saveMiniAppLanguage } from "../src/liteAppLanguage.ts";

const values = new Map([["lile-lang", "en"]]);
const storage = {
  getItem(key) { return values.get(key) ?? null; },
  setItem(key, value) { values.set(key, value); },
};

assert.equal(miniAppLanguage("ordering", "en", storage), "zh", "Cellar defaults to Chinese");
assert.equal(miniAppLanguage("news", "en", storage), "zh", "News defaults to Chinese independently");
saveMiniAppLanguage("ordering", "en", storage);
assert.equal(miniAppLanguage("ordering", "zh", storage), "en", "Cellar preference persists independently");
assert.equal(storage.getItem("lile-lang"), "en", "Cellar preference does not change the library language");
assert.equal(miniAppLanguage("news", "en", storage), "zh", "Cellar preference does not change News");
saveMiniAppLanguage("news", "en", storage);
assert.equal(miniAppLanguage("news", "zh", storage), "en", "News preference persists independently");
saveMiniAppLanguage("ordering", "zh", storage);
assert.equal(miniAppLanguage("ordering", "en", storage), "zh", "Cellar manual switch persists");
assert.equal(miniAppLanguage("news", "zh", storage), "en", "Cellar preference does not change News preference");
console.log("LiteApp language regression passed");
