import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadAgentSnapshot, SNAPSHOT_INVALID } from "./agent-snapshot.js";
import { createCalculationServer } from "./calculation-tools.js";
const loaded = await loadAgentSnapshot(process.argv.slice(2)).catch(() => {
  process.stderr.write(`${SNAPSHOT_INVALID}\n`);
  process.exit(1);
});
await createCalculationServer(loaded).connect(new StdioServerTransport());
