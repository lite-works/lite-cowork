import type { BillingRecord, EventItem, Task } from "./types";

function collectCalls(task: Task, events: EventItem[]) {
  const calls = new Map<number, BillingRecord>();
  function add(record: BillingRecord) {
    const call = record?.call;
    if (!call || !Number.isSafeInteger(call) || call < 1 || calls.has(call)) return;
    const cost = typeof record.costUsd === "string" ? record.costUsd.trim() : "";
    calls.set(call, {
      call,
      costUsd: /^\d{1,24}(?:\.\d{1,24})?$/.test(cost) ? cost : undefined,
      generationId: typeof record.generationId === "string" ? record.generationId : undefined,
    });
  }
  // Persisted calls take precedence over replayed stream events.
  task.billing?.forEach(add);
  for (const event of events) {
    if (event.type !== "billing") continue;
    try {
      add(JSON.parse(event.text));
    } catch {
      // A damaged stream record must not interrupt task review.
    }
  }
  return [...calls.values()].sort((a, b) => a.call! - b.call!);
}

function reportedTotal(costs: string[]) {
  const parts = costs.map(cost => cost.split("."));
  const scale = parts.reduce((n, [, fraction]) => Math.max(n, fraction?.length ?? 0), 2);
  const units = parts.reduce((sum, [whole, fraction = ""]) =>
    sum + BigInt(whole + fraction.padEnd(scale, "0")), 0n);
  const digits = units.toString().padStart(scale + 1, "0");
  return "$" + digits.slice(0, -scale) + "." + digits.slice(-scale);
}

export function TaskUsage({ task, events, lang }: { task: Task; events: EventItem[]; lang: string }) {
  const calls = collectCalls(task, events);
  if (!calls.length) return null;
  const costs = calls.flatMap(record => record.costUsd ? [record.costUsd] : []);
  const pending = calls.length - costs.length;
  const zh = lang === "zh";
  const unknown = zh ? "费用未知" : "Cost unknown";
  return (
    <details className="billing-card">
      <summary className="billing-heading">
        <span>{zh ? "AI 用量" : "AI usage"}</span>{" "}
        <span>{costs.length ? (zh ? "已报告费用 " : "Reported cost ") + reportedTotal(costs) : unknown}</span>
      </summary>
      <div className="billing-meta">
        {zh ? costs.length + " 已计费 · " + pending + " 待确认 · " + calls.length + " 次调用"
          : costs.length + " cost reported · " + pending + " unconfirmed · " + calls.length + (calls.length === 1 ? " call" : " calls")}
      </div>
      <ul className="billing-list">
        {calls.map(record => (
          <li key={record.call}>
            <span>{zh ? "第 " + record.call + " 次调用" : "Call " + record.call}</span>
            <strong>{record.costUsd ? "$" + record.costUsd : unknown}</strong>
            {record.generationId && <code>{record.generationId}</code>}
          </li>
        ))}
      </ul>
    </details>
  );
}
