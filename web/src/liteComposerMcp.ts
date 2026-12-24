const MAX_MODEL_PROMPT_BYTES = 56_000;

export const RESULT_TOO_LONG_EN = "The result is too long to verify in full. Narrow the request and try again.";
export const RESULT_TOO_LONG_ZH = "结果太长，无法完整核对。请缩小查询范围后重试。";

export function compactMCPValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(compactMCPValue);
    if (items.length > 0 && items.every(item => item !== null && typeof item === "object" && !Array.isArray(item))) {
      const columns = Object.keys(items[0] as Record<string, unknown>);
      if (items.every(item => {
        const keys = Object.keys(item as Record<string, unknown>);
        return keys.length === columns.length && columns.every(key => Object.prototype.hasOwnProperty.call(item, key));
      })) {
        return { $table: { columns, rows: items.map(item => columns.map(key => (item as Record<string, unknown>)[key])) } };
      }
    }
    return items;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compactMCPValue(item)]));
  }
  return value;
}

export function serializeCompleteMCPResult(text: string): string {
  const parsed = JSON.parse(text) as unknown;
  return JSON.stringify(compactMCPValue(parsed));
}

export function assertPromptFits(prompt: string, lang: "zh" | "en"): void {
  if (new TextEncoder().encode(prompt).byteLength > MAX_MODEL_PROMPT_BYTES) {
    throw new Error(lang === "zh" ? RESULT_TOO_LONG_ZH : RESULT_TOO_LONG_EN);
  }
}

export function orderingQuantityQuestion(command: string): boolean {
  const text = command.toLocaleLowerCase();
  const order = /订货|订购|订单|补货|order|reorder/.test(text);
  const quantity = /数量|几箱|多少箱|件数|建议量|订货量|quantity|how many|largest|maximum|最多|最大/.test(text);
  return order && quantity;
}

export function selectedStoryDraftRequest(command: string): boolean {
  const text = command.toLocaleLowerCase();
  if (/不要保存|别保存|无需保存|不必保存|先别保存|不要写入|不写入|只给建议|只问问|don't save|do not save|without saving|do not write/.test(text)) return false;
  const story = /新闻|素材|稿件|报道|原稿|正文|标题|段落|story|article|draft|title|paragraph|body/.test(text);
  const draftVerb = /起草|撰写|写作|写一|生成(?:中文|英文)?(?:稿|报道)|\bwrite\b|\bcompose\b|\bcreate\b/.test(text);
  const edit = /修改|改写|改成|调整|压缩|缩短|润色|改稿|重写|revise|edit|rewrite|change|shorten/.test(text);
  const save = /保存|存为|写入|save|store/.test(text);
  const draftBeforeSave=text.indexOf("draft")>=0&&text.indexOf("save")>text.indexOf("draft");
  return story && (((draftVerb||draftBeforeSave) && save) || edit);
}

export type GeneratedNewsDraft = {title:string;body:string;language:"zh-CN"|"en"};

export function parseGeneratedNewsDraft(text:string, expectedLanguage:"zh-CN"|"en"):GeneratedNewsDraft {
  const value=JSON.parse(text) as unknown;
  if(!value||typeof value!=="object"||Array.isArray(value)) throw new Error("invalid draft object");
  const record=value as Record<string,unknown>;
  const keys=Object.keys(record).sort();
  if(keys.length!==3||keys[0]!=="body"||keys[1]!=="language"||keys[2]!=="title") throw new Error("invalid draft fields");
  if(typeof record.title!=="string"||!record.title.trim()||record.title.length>1000||
     typeof record.body!=="string"||!record.body.trim()||record.body.length>300000||
     (record.language!=="zh-CN"&&record.language!=="en")||record.language!==expectedLanguage) throw new Error("invalid draft content");
  return {title:record.title.trim(),body:record.body,language:record.language};
}

export type NewsVerificationFailure = "access_changed"|"not_connected"|"confirmation_not_granted"|"subprocess_not_started"|"app_call_failed"|"response_timeout"|"invalid_record"|"draft_mismatch"|"unknown";

// Keep failure diagnostics useful without reflecting tool arguments, source text,
// generated copy, tokens, or raw host errors into the conversation.
export function newsVerificationFailure(error:unknown):NewsVerificationFailure {
  const message=error instanceof Error?error.message:String(error);
  if(message.includes("MCP_ACCESS_REVOKED")||message.includes("app authorization is no longer valid")) return "access_changed";
  if(message.includes("MCP_NOT_CONNECTED")) return "not_connected";
  if(message.includes("explicit native confirmation was not granted")) return "confirmation_not_granted";
  if(message.includes("LiteApp MCP subprocess could not start")) return "subprocess_not_started";
  if(message.includes("MCP_CALL_FAILED")) return "app_call_failed";
  if(message.includes("No response")||message.includes("response was missing")) return "response_timeout";
  if(message.includes("Unexpected token")||message.includes("is not valid JSON")||message.includes("invalid response")) return "invalid_record";
  if(message.includes("differs from the requested edit")) return "draft_mismatch";
  return "unknown";
}

export function newsVerificationFailureLabel(code:NewsVerificationFailure,lang:"zh"|"en"):string {
  const labels:Record<NewsVerificationFailure,[string,string]>={
    access_changed:["app access changed","应用访问权限已变化"],
    not_connected:["app MCP is not connected","应用 MCP 尚未连接"],
    confirmation_not_granted:["read confirmation was not granted","未获得读取确认"],
    subprocess_not_started:["the app MCP process did not start","应用 MCP 进程未启动"],
    app_call_failed:["the app MCP read failed","应用 MCP 回读失败"],
    response_timeout:["the app did not return a read result","应用未返回回读结果"],
    invalid_record:["the read result was invalid","回读结果无效"],
    draft_mismatch:["the saved draft did not match","保存的草稿与请求不一致"],
    unknown:["the read result could not be verified","无法验证回读结果"],
  };
  return labels[code][lang==="zh"?1:0];
}

export function parseSnapshotContext(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  if (start < 0) return {};
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === "{") depth++;
    else if (character === "}" && --depth === 0) {
      try {
        const parsed = JSON.parse(text.slice(start, index + 1)) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
      } catch { return {}; }
    }
  }
  return {};
}

export function selectedStoreFromContext(context: Record<string, unknown>): string | undefined {
  const filters = context.filters;
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return undefined;
  const store = (filters as Record<string, unknown>).store;
  return typeof store === "string" && store.trim() ? store : undefined;
}

export function toolTrace(tool: string, rawResult: string, lang: "zh" | "en"): string {
  let rows: number | undefined;
  try {
    const parsed = JSON.parse(rawResult) as { rows?: unknown };
    if (Array.isArray(parsed?.rows)) rows = parsed.rows.length;
    else if (parsed?.rows && typeof parsed.rows === "object" && !Array.isArray(parsed.rows)) {
      const tableRows = (parsed.rows as {$table?: {rows?: unknown}}).$table?.rows;
      if (Array.isArray(tableRows)) rows = tableRows.length;
    }
  } catch { /* Trace metadata is best effort and never includes content. */ }
  if (lang === "zh") return `已完成 ${tool}${rows === undefined ? "" : ` · ${rows} 行`}`;
  return `Completed ${tool}${rows === undefined ? "" : ` · ${rows} rows`}`;
}
