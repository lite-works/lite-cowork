import express from "express";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { z } from "zod";
import {
  defaults,
  type Dataset,
  type Decision,
  type ForecastResidualProfile,
  type ForecastOrderPlan,
  type PromotionErrorMetrics,
  type PromotionHistoryProfile,
} from "../src/domain.js";
import { importFiles, inspectFiles, type UploadFile } from "./import.js";
import { calculate, dayDiff } from "./rules.js";
import { rollingOriginBacktest } from "./forecast.js";
import { forecastOrderPlan } from "./rules.js";
import {
  FORECAST_SCOPE_LIMIT_ERROR,
  FORECAST_TIME_LIMIT_ERROR,
  getForecastScopeLimitError,
  isForecastTimedOut,
} from "./forecast-limits.js";
import { summarizeForecastHistoryCoverageSkus } from "./history-coverage.js";
import { createCalendarEventLookup, runGlobalForecastBacktest } from "./global-forecast.js";
import { buildCalendarEventScenarioProfile, type CalendarEventResidual } from "./calendar-event-scenario.js";
import { CalendarPlaceboRunner } from "./calendar-placebo-jobs.js";
import {
  buildTrainingVelocityRates,
  summarizeResidualProfiles,
  summarizePrequentialUpperBounds,
  summarizePrequentialHorizonUpperBounds,
  estimateCurrentHorizonDemandMargins,
  MIN_PREQUENTIAL_ORIGINS,
  MAX_VELOCITY_RATE_ROWS,
  type OuterResidual,
} from "./residual-profile.js";
import { backtestPromotionEvents } from "./promotion-backtest.js";
import {
  ForecastWorkerUnavailableError,
  runForecastModelWorker,
} from "./global-forecast-worker.js";
import { exportCsv, reviewedReportRows } from "./export.js";
import { liveAnalysis, assertAgentResultCurrent, clearAgentSessions } from "./agent.js";
import { HistoryStore } from "./history-store.js";
import { ImportUploadSessions } from "./import-upload-sessions.js";
import { WorkspaceCommitGate } from "./workspace-commit-gate.js";
import { analyzeDemandHistory, analyzeDemandSeries, type HistoryAnalytics } from "../src/analytics.js";
import {
  publicProviderState,
  discoverBadlands,
  selectProvider,
  providerConnected,
  disconnectProvider,
} from "./provider.js";
import { DiagnosticRunner } from "./diagnostics.js";
const app = express();
const httpServer = createServer(app);
const hostToken = process.env.LILE_ORDERING_TOKEN;
if (!hostToken || !process.env.LILE_ORDERING_GATEWAY) throw new Error("Start Ordering through Lite Cowork");
app.use((req,res,next) => {
  if (req.headers.authorization !== "Bearer " + hostToken) return res.sendStatus(403);
  next();
});
// Closing the parent pipe on exit also terminates this on-demand worker.
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
const port = Number(process.env.PORT ?? 4317);
const token = randomBytes(24).toString("hex");
const root = resolve(process.env.CELLAR_DATA_DIR ?? ".data");
await mkdir(root, { recursive: true });
const statePath = resolve(root, "state.json");
const historyStore = new HistoryStore(resolve(root, "history.sqlite"));
const importUploadSessions = await ImportUploadSessions.open(resolve(root, "import-upload-staging"));
let dataset: Dataset | null = null;
let historyAnalytics: HistoryAnalytics = analyzeDemandHistory([]);
let historyStores: string[] = [];
let decisions: Record<string, Decision> = {};
let version = 0;
let agentBusy = false;
let agentRequest: AbortController | null = null;
const workspaceCommitGate = new WorkspaceCommitGate();
let allowUploadedReports = false;
let consentRevision = Symbol();
let savingPermissions = false;
const desktop = process.env.CELLAR_DESKTOP === "1";
let language: "en" | "zh-CN" = "en";
const preferencesPath = resolve(root, "preferences.json");
const mappingProfilesPath = resolve(root, "mapping-profiles.json");
const mappingProfileSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().uuid(), name: z.string().trim().min(1).max(60),
  kind: z.enum(["reorder", "reference", "current", "future", "history", "calendar", "assortment", "inbound"]),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  headerRow: z.number().int().min(0).max(20),
  columns: z.record(z.string().max(32), z.number().int().min(0).max(200)).refine((columns) => {
    const fields = ["sku", "name", "category", "brand", "packageSize", "snapshotDate", "store", "onHand", "inTransit", "sales14", "sales90", "casePack", "moq", "increment", "asOf", "price", "promo", "start", "end", "unitsSold", "stockout", "promotion", "calendarAvailableFrom", "coveredStart", "coveredEnd", "coverageComplete", "eventDate", "eventType", "receiptRef", "expectedReceiptDate", "receiptUnits"];
    const indexes = Object.values(columns);
    return Object.keys(columns).length <= 40 && Object.keys(columns).every((field) => fields.includes(field)) && new Set(indexes).size === indexes.length;
  }),
  units: z.enum(["canonical-sellable-units-and-cad-per-sellable-unit", "store-scoped-event-calendar-dates", "store-scoped-assortment-snapshots", "store-scoped-inbound-receipts"]),
  reviewedAt: z.string().datetime(),
}).strict();
let mappingProfiles: z.infer<typeof mappingProfileSchema>[] = [];
let mappingProfilesWarning = false;
try {
  const storage = z.object({ schemaVersion: z.literal(1), profiles: z.array(mappingProfileSchema).max(100) }).strict().parse(JSON.parse(await readFile(mappingProfilesPath, "utf8")));
  mappingProfiles = storage.profiles;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") mappingProfilesWarning = true;
}
try {
  const saved = JSON.parse(await readFile(preferencesPath, "utf8"));
  if (saved.language === "zh-CN") language = "zh-CN";
} catch {
  /* First launch uses the default language. */
}

const permissionsPath = resolve(root, "agent-permissions.json");
try {
  allowUploadedReports =
    JSON.parse(await readFile(permissionsPath, "utf8")).allowUploadedReports ===
    true;
} catch {
  /* No permission has been granted yet. */
}
const diagnostics = new DiagnosticRunner({
  allowUploaded: () => allowUploadedReports,
  save: async (job, assertCurrent) => {
    const directory = resolve(root, "diagnostics");
    await mkdir(directory, { recursive: true });
    assertCurrent();
    await writeFile(resolve(directory, `${job.id}.json`), JSON.stringify(job));
  },
});
const calendarPlaceboJobs = new CalendarPlaceboRunner();
process.once("exit", () => calendarPlaceboJobs.clear());
process.once("exit", () => historyStore.close());
const savedWorkspace = historyStore.loadMetadata();
if (savedWorkspace) {
  // Keep old synthetic demo data on disk for recovery, but never admit it as
  // customer input or expose its associated decisions through the app.
  if (savedWorkspace.dataset?.synthetic !== true) {
    dataset = savedWorkspace.dataset;
    decisions = savedWorkspace.decisions;
  }
} else {
  let legacyText: string | null = null;
  try {
    legacyText = await readFile(statePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error("Saved workspace could not be read; the original file was preserved.", { cause: error });
  }
  if (legacyText !== null) {
    const legacy = JSON.parse(legacyText);
    const legacySynthetic = legacy.dataset?.synthetic === true;
    dataset = !legacySynthetic && legacy.dataset
      ? { ...legacy.dataset, history: legacy.dataset.history ?? [] }
      : null;
    decisions = legacySynthetic ? {} : legacy.decisions ?? {};
    // Preserve legacy synthetic state verbatim rather than migrating it into
    // the customer workspace store.
    if (!legacySynthetic) {
      historyStore.save(dataset, decisions);
      try {
        await rename(statePath, `${statePath}.migrated.bak`);
      } catch {
        console.warn("SQLite migration succeeded; the legacy state remains at its original path.");
      }
    }
  }
}
// An older store may contain history without an active workspace pointer.
// Startup cannot distinguish it from an abandoned import, so preserve it.
function summarizeHistory(next: Dataset | null) {
  if (!next) return { historyAnalytics: analyzeDemandHistory([]), historyStores: [] as string[] };
  const summary = analyzeDemandHistory(next.history ?? []);
  historyStores = [...new Set((next.history ?? []).map((row) => row.store))].sort((a, b) => a.localeCompare(b));
  historyAnalytics = { ...summary, seriesRows: summary.seriesRows.slice(0, 50) };
}
function summarizeStoredHistory(next: Dataset | null) {
  if (!next) return summarizeHistory(null);
  const summary = analyzeDemandSeries(historyStore.iterateSeries(next.id));
  historyStores = historyStore.stores(next.id);
  historyAnalytics = { ...summary, seriesRows: summary.seriesRows.slice(0, 50) };
}
if (dataset?.history?.length) {
  summarizeHistory(dataset);
  dataset = { ...dataset, history: [] };
} else {
  summarizeStoredHistory(dataset);
}
function workspacePayload() {
  if ((!desktop && !providerConnected()) || !dataset)
    return {
      dataset: null,
      decisions: {},
      historyAnalytics: analyzeDemandHistory([]),
      historyStores: [],
    };
  return {
    dataset: { ...dataset, history: [] },
    decisions,
    historyAnalytics,
    historyStores,
  };
}
const settingsSchema = z
  .object({
    coverage: z.number().int().min(1).max(60),
    lead: z.number().int().min(0).max(30),
    safety: z.number().int().min(0).max(30),
    recentWeight: z.number().min(0).max(1),
    uplift: z.number().min(1).max(3),
    maxAge: z.number().int().min(1).max(30),
  })
  .strict();
const querySchema = z.object({
  store: z.string().trim().min(1).max(80),
  settings: settingsSchema,
});
function storeInDataset(store: string) {
  return (
    !dataset ||
    dataset.stocks.some((stock) => stock.store === store) ||
    historyStore.hasStore(dataset.id, store)
  );
}
function rejectUnknownDatasetStore(res: express.Response, store: string) {
  if (storeInDataset(store)) return false;
  res
    .status(400)
    .json({ error: "Choose a store included in the loaded reports." });
  return true;
}
let writes = Promise.resolve();
function persist(nextDataset = dataset, nextDecisions = decisions) {
  writes = writes.catch(() => {}).then(() => historyStore.save(nextDataset, nextDecisions));
  return writes;
}
app.use((req, res, next) => {
  const hostname = req.hostname;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
    return res.status(403).json({ error: "Local host required." });
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (process.env.NODE_ENV === "production")
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
  if (req.path.startsWith("/api")) res.setHeader("Cache-Control", "no-store");
  next();
});
const streamedUploadPath = (path: string) =>
  /^\/api\/import\/session\/[a-f0-9]{48}\/files\/\d+\/chunks\/\d+$/.test(path);
app.use(
  express.json({
    limit: "28mb",
    type: (req) => !streamedUploadPath((req.url ?? "").split("?", 1)[0]),
  }),
);
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.headers["x-cellar-token"] !== token)
    return res.status(403).json({ error: "Session expired; reload the page." });
  next();
});
app.use("/api", (req, res, next) => {
  const normalizedPath = req.path.replace(/\/+$/, "") || "/";
  const setupRoutes = new Set([
    "/state",
    "/preferences",
    "/agent/provider/models",
    "/agent/provider",
    "/agent/provider/disconnect",
  ]);
  if (!desktop && !providerConnected() && !setupRoutes.has(normalizedPath))
    return res
      .status(403)
      .json({
        error:
          "AGENT_KEY_REQUIRED: connect a verified AI service API key to use this workspace.",
      });
  const providerRequired =
    normalizedPath === "/agent" ||
    normalizedPath.startsWith("/diagnostics") ||
    (normalizedPath === "/agent/permissions" &&
      req.body?.allowUploadedReports === true);
  if (providerRequired && !providerConnected())
    return res
      .status(403)
      .json({
        error:
          "AI_PROVIDER_REQUIRED: connect a verified AI service before requesting AI analysis.",
      });
  next();
});
app.get("/api/state", (_req, res) =>
  res.json({
    ...workspacePayload(),
    token,
    defaults,
    ...publicProviderState(),
    workspaceReady: desktop || providerConnected(),
    desktop,
    language,
    allowUploadedReports,
  }),
);
let preferenceWrites = Promise.resolve();
app.post("/api/preferences", async (req, res) => {
  const preference = z
    .object({ language: z.enum(["en", "zh-CN"]) })
    .strict()
    .parse(req.body);
  preferenceWrites = preferenceWrites
    .catch(() => {})
    .then(async () => {
      await writeFile(preferencesPath + ".tmp", JSON.stringify(preference));
      await rename(preferencesPath + ".tmp", preferencesPath);
      language = preference.language;
    });
  await preferenceWrites;
  res.json({ language });
});
app.get("/api/mapping-profiles", (_req, res) => res.json({ profiles: mappingProfiles, warning: mappingProfilesWarning }));
let mappingProfileWrites = Promise.resolve();
app.post("/api/mapping-profiles", async (req, res) => {
  if (mappingProfilesWarning) return res.status(409).json({ error: "Saved mapping profiles could not be read. Preserve the profile file for recovery before replacing it." });
  const profile = mappingProfileSchema.parse(req.body);
  const next = [...mappingProfiles.filter((item) => item.id !== profile.id && item.name !== profile.name), profile].slice(-100);
  mappingProfileWrites = mappingProfileWrites.catch(() => {}).then(async () => {
    await writeFile(mappingProfilesPath + ".tmp", JSON.stringify({ schemaVersion: 1, profiles: next }));
    await rename(mappingProfilesPath + ".tmp", mappingProfilesPath);
    mappingProfiles = next;
  });
  await mappingProfileWrites;
  res.json({ profiles: mappingProfiles });
});
app.post("/api/demo", (_req, res) => res.sendStatus(404));
const uploadSchema = z
  .array(
    z
      .object({
        name: z.string().max(120),
        kind: z
          .enum(["reorder", "reference", "current", "future", "history", "calendar", "assortment", "inbound"])
          .optional(),
        sheetKinds: z.record(
          z.string().regex(/^\d{1,2}$/),
          z.enum(["reorder", "reference", "current", "future", "history", "calendar", "assortment", "inbound"]),
        ).optional(),
        sheetMappings: z.record(
          z.string().regex(/^\d{1,2}$/),
          z.object({
            headerRow: z.number().int().min(0).max(20),
            columns: z.record(z.string().max(32), z.number().int().min(0).max(200)).refine((columns) => Object.keys(columns).length <= 40),
          }).strict(),
        ).optional(),
        content: z.string().max(14_000_000),
      })
      .strict(),
  )
  .min(1)
  .max(20);
const uploadSessionManifestSchema = z
  .object({
    files: z.array(
      z.object({
        name: z.string().trim().min(1).max(120),
        size: z.number().int().nonnegative().safe(),
        kind: z
          .enum(["reorder", "reference", "current", "future", "history", "calendar", "assortment", "inbound"])
          .optional(),
      }).strict(),
    ).min(1).max(20),
  })
  .strict();
const uploadSessionReviewSchema = z
  .object({
    files: z.array(
      uploadSchema.element.omit({ content: true }).strict(),
    ).min(1).max(20),
  })
  .strict();
const uploadSessionImportSchema = z
  .object({
    files: uploadSessionReviewSchema.shape.files,
    confirmOcrReview: z.boolean().optional(),
  })
  .strict();
app.post("/api/import/session", async (req, res) => {
  const { files } = uploadSessionManifestSchema.parse(req.body);
  const session = await importUploadSessions.create(files);
  res.json({ sessionId: session.id });
});
app.put("/api/import/session/:sessionId/files/:index/chunks/:chunkIndex", async (req, res) => {
  const sessionId = z.string().regex(/^[a-f0-9]{48}$/).parse(req.params.sessionId);
  const index = z.coerce.number().int().min(0).max(19).parse(req.params.index);
  const chunkIndex = z.coerce.number().int().min(0).max(999).parse(req.params.chunkIndex);
  const session = importUploadSessions.get(sessionId);
  if (!session) return res.status(404).json({ error: "Upload session expired; select the reports again." });
  const file = session.files[index];
  if (!file) return res.status(404).json({ error: "Report file not found in this upload session." });
  if (file.uploaded) return res.status(409).json({ error: "This report file was already uploaded." });
  if (chunkIndex !== file.nextChunk) return res.status(409).json({ error: "Upload chunks must arrive in order; restart this report upload." });
  if (req.headers["content-type"]?.split(";", 1)[0] !== "application/octet-stream")
    return res.status(415).json({ error: "Upload report bytes as application/octet-stream." });
  const expectedLength = Math.min(1_048_576, Math.max(0, file.size - file.receivedBytes));
  const declaredLength = req.headers["content-length"];
  if (declaredLength !== undefined && Number(declaredLength) !== expectedLength)
    return res.status(400).json({ error: "Uploaded report size did not match the selected file." });
  let received = 0;
  const sizeGuard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      callback(received > expectedLength ? new Error("Uploaded report chunk exceeded its declared size.") : null, chunk);
    },
    flush(callback) {
      callback(received === expectedLength ? null : new Error("Uploaded report chunk size did not match its declaration."));
    },
  });
  try {
    await pipeline(req, sizeGuard, createWriteStream(file.path, { flags: chunkIndex === 0 ? "wx" : "a" }));
    file.receivedBytes += received;
    file.nextChunk += 1;
    file.uploaded = file.receivedBytes === file.size;
    res.status(204).end();
  } catch (error) {
    await rm(file.path, { force: true });
    file.receivedBytes = 0;
    file.nextChunk = 0;
    file.uploaded = false;
    throw error;
  }
});
app.post("/api/import/session/:sessionId/inspect", async (req, res) => {
  const sessionId = z.string().regex(/^[a-f0-9]{48}$/).parse(req.params.sessionId);
  const session = importUploadSessions.get(sessionId);
  if (!session) return res.status(404).json({ error: "Upload session expired; select the reports again." });
  const { files } = uploadSessionReviewSchema.parse(req.body);
  if (files.length !== session.files.length || files.some((file, index) => file.name !== session.files[index].name))
    return res.status(409).json({ error: "Upload review files changed. Select the reports again." });
  if (session.files.some((file) => !file.uploaded))
    return res.status(409).json({ error: "Finish uploading every report before previewing." });
  const stagedFiles = files.map((file, index) => ({ ...file, content: "", stagedPath: session.files[index].path }));
  res.json(await inspectFiles(stagedFiles));
});
app.delete("/api/import/session/:sessionId", async (req, res) => {
  const sessionId = z.string().regex(/^[a-f0-9]{48}$/).parse(req.params.sessionId);
  await importUploadSessions.remove(sessionId);
  res.status(204).end();
});
app.post("/api/import/inspect", async (req, res) => {
  const files = uploadSchema.parse(req.body.files);
  res.json(await inspectFiles(files));
});
async function importAndActivate(files: UploadFile[], confirmOcrReview: boolean) {
  if (agentBusy) return { status: 409, body: { error: "Wait for the analysis to finish." } };
  const candidateId = randomBytes(16).toString("hex");
  historyStore.beginHistoryCandidate(candidateId);
  let candidateActivated = false;
  try {
  const next = await importFiles(files, false, confirmOcrReview, {
    datasetId: candidateId,
    write: (rows) => historyStore.stageCandidateHistory(candidateId, rows),
  });
  // Allow diagnostic imports into an empty workspace. Never retire a saved
  // draft for a bundle with no current inventory and price pair.
  if (Object.keys(decisions).length) {
    const today = new Date().toISOString().slice(0, 10);
    const fresh = ({ asOf }: { asOf: string }) => {
      const age = dayDiff(today, asOf);
      return age >= 0 && age <= defaults.maxAge;
    };
    const priced = new Set(next.current.filter(fresh).map((price) => price.sku));
    if (!next.sources.some((s) => s.kind === "reorder") ||
        !next.stocks.some((stock) => fresh(stock) && priced.has(stock.sku))) {
      historyStore.discardHistoryCandidate(candidateId);
      return { status: 422, body: { error: "Inventory or prices are missing, stale or future-dated. Your reviewed draft was kept. Choose current reports." } };
    }
  }
  const releaseCommit = workspaceCommitGate.tryAcquire();
  if (!releaseCommit) {
    historyStore.discardHistoryCandidate(candidateId);
    return { status: 409, body: { error: "A workspace update is already in progress." } };
  }
  let retiredDatasetId: string | null = null;
  try {
    writes = writes.catch(() => {}).then(() => {
      retiredDatasetId = historyStore.activateHistoryCandidate(next, {});
    });
    await writes;
    candidateActivated = true;
    diagnostics.clear();
    calendarPlaceboJobs.clear();
    dataset = { ...next, history: [] };
    decisions = {};
    version++;
    summarizeStoredHistory(dataset);
    const body = workspacePayload();
    if (retiredDatasetId && retiredDatasetId !== candidateId)
      void historyStore.removeHistoryDataset(retiredDatasetId).catch(() => {});
    return { status: 200, body };
  } finally {
    releaseCommit();
  }
  } catch (error) {
    if (!candidateActivated) historyStore.discardHistoryCandidate(candidateId);
    throw error;
  }
}
app.post("/api/import", async (req, res) => {
  const files = uploadSchema.parse(req.body.files);
  const confirmOcrReview = z.boolean().optional().parse(req.body.confirmOcrReview) ?? false;
  const result = await importAndActivate(files, confirmOcrReview);
  res.status(result.status).json(result.body);
});
app.post("/api/import/session/:sessionId/import", async (req, res) => {
  const sessionId = z.string().regex(/^[a-f0-9]{48}$/).parse(req.params.sessionId);
  const session = importUploadSessions.get(sessionId);
  if (!session) return res.status(404).json({ error: "Upload session expired; select the reports again." });
  const { files, confirmOcrReview = false } = uploadSessionImportSchema.parse(req.body);
  if (files.length !== session.files.length || files.some((file, index) => file.name !== session.files[index].name))
    return res.status(409).json({ error: "Upload review files changed. Select the reports again." });
  if (session.files.some((file) => !file.uploaded))
    return res.status(409).json({ error: "Finish uploading every report before importing." });
  const stagedFiles = files.map((file, index) => ({ ...file, content: "", stagedPath: session.files[index].path }));
  const result = await importAndActivate(stagedFiles, confirmOcrReview);
  if (result.status === 200) await importUploadSessions.remove(sessionId);
  res.status(result.status).json(result.body);
});
app.post("/api/calculate", (req, res) => {
  const { store, settings } = querySchema.parse(req.body);
  if (rejectUnknownDatasetStore(res, store)) return;
  res.json({ rows: dataset ? calculate(dataset, store, settings) : [] });
});
app.post("/api/forecast/backtest", async (req, res) => {
  if (!dataset) return res.status(400).json({ error: "Load reports first." });
  const activeDataset = dataset;
  const forecastStartedAt = Date.now();
  const input = z
    .object({
      store: z.string().trim().min(1).max(80),
      settings: settingsSchema,
      seasonalPeriodDays: z.union([z.literal(7), z.literal(365), z.literal("auto")]).default(7),
    })
    .strict()
    .parse(req.body);
  if (rejectUnknownDatasetStore(res, input.store)) return;
  const horizonDays =
    input.settings.lead + input.settings.coverage + input.settings.safety;
  if (horizonDays < 1 || horizonDays > 90)
    return res.status(400).json({
      error: "Forecast horizon must be from 1 to 90 lead, coverage and safety days.",
    });
  const historyRowCount = historyStore.historyRowCount(activeDataset.id, input.store);
  const historySkus = historyStore.skus(activeDataset.id, input.store).sort((a, b) => a.localeCompare(b));
  if (getForecastScopeLimitError(historySkus.length, historyRowCount))
    return res.status(413).json({ error: FORECAST_SCOPE_LIMIT_ERROR });
  const isTimedOut = () => isForecastTimedOut(forecastStartedAt, Date.now());
  const totalSeries = historySkus.length;
  const profileResiduals: OuterResidual[] = [];
  let profileLimitExceeded = false;
  const maxProfileResidualRows = 50_000;
  const results = [];
  const orderPlans: ForecastOrderPlan[] = [];
  let profileTrainingRates: ReturnType<typeof buildTrainingVelocityRates>["rows"] = [];
  let profileHorizonUpperBoundRows: ForecastResidualProfile["horizonUpperBoundRows"] = [];
  const forecastToday = new Date().toISOString().slice(0, 10);
  const currentOriginDate = new Date(Date.parse(`${forecastToday}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
  const calendarEventLookup = createCalendarEventLookup(activeDataset.calendar ?? []);
  const calendarEventResiduals: CalendarEventResidual[] = [];
  const maxCalendarEventResidualRows = 250_000;
  let calendarEventResidualLimitExceeded = false;
  const promotionRows: ReturnType<typeof backtestPromotionEvents>[] = [];
  for (let seriesIndex = 0; seriesIndex < historySkus.length; seriesIndex += 1) {
    if (seriesIndex > 0 && seriesIndex % 16 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (req.aborted || res.destroyed) return;
      if (isTimedOut()) return res.status(504).json({ error: FORECAST_TIME_LIMIT_ERROR });
      if (!desktop && !providerConnected())
        return res.status(403).json({ error: "AGENT_KEY_REQUIRED: reconnect before continuing this forecast." });
      if (dataset?.id !== activeDataset.id)
        return res.status(409).json({ error: "The active report history changed. Run the forecast again." });
    }
    const sku = historySkus[seriesIndex];
    const observations = historyStore.series(activeDataset.id, input.store, sku);
    if (!observations.length) continue;
    const result = rollingOriginBacktest(observations, {
      horizonDays,
      seasonalPeriodDays: input.seasonalPeriodDays === 365 ? 365 : 7,
      seasonalPeriodMode: input.seasonalPeriodDays === "auto" ? "auto" : "fixed",
    }, (row) => {
      if (profileResiduals.length >= maxProfileResidualRows) {
        profileLimitExceeded = true;
      } else {
        profileResiduals.push({ store: input.store, sku, ...row });
      }
      const targetDate = new Date(
        Date.parse(`${row.originDate}T00:00:00.000Z`) + (row.leadDay - 1) * 86_400_000,
      ).toISOString().slice(0, 10);
      const calendarEvents = calendarEventLookup(input.store, targetDate, row.originDate);
      if (calendarEvents.status !== "known" || !calendarEvents.eventTypes.length) return;
      for (const eventType of calendarEvents.eventTypes) {
        if (calendarEventResiduals.length >= maxCalendarEventResidualRows) {
          calendarEventResidualLimitExceeded = true;
          return;
        }
        calendarEventResiduals.push({
          store: input.store,
          sku,
          originDate: row.originDate,
          targetDate,
          eventType,
          seasonalPeriodDays: row.seasonalPeriodDays,
          forecast: row.forecast,
          actual: row.actual,
        });
      }
    });
    results.push(result);
    promotionRows.push(backtestPromotionEvents(observations, input.settings.uplift));
  }
  const calendarEventScenarioProfile = calendarEventResidualLimitExceeded
    ? {
        status: "withheld" as const,
        effects: [],
        reason: "Event-day calibration exceeded its 250,000-row resource limit.",
      }
    : calendarEventResiduals.some((row) => row.originDate >= currentOriginDate)
      ? {
          status: "withheld" as const,
          effects: [],
          reason: "Sales history includes forecast origins after the current planning date.",
        }
      : buildCalendarEventScenarioProfile(calendarEventResiduals, currentOriginDate);
  let residualProfile: ForecastResidualProfile = {
    status: "no-scored-residuals",
    matchedResidualRows: 0,
    unmatchedResidualRows: 0,
    minimumQuantileSamples: 20,
    rows: [],
    upperBoundRows: [],
    horizonUpperBoundRows: [],
    minimumCalibrationOrigins: MIN_PREQUENTIAL_ORIGINS,
    minimumTestOrigins: MIN_PREQUENTIAL_ORIGINS,
  };
  if (profileLimitExceeded) {
    residualProfile = { ...residualProfile, status: "limits-exceeded" };
  } else if (profileResiduals.length) {
    const originDates = [...new Set(profileResiduals.map((row) => row.originDate))];
    const trainingRates: ReturnType<typeof buildTrainingVelocityRates>["rows"] = [];
    let ratesLimitExceeded = false;
    for (let seriesIndex = 0; seriesIndex < historySkus.length; seriesIndex += 1) {
      if (seriesIndex > 0 && seriesIndex % 32 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (req.aborted || res.destroyed) return;
        if (isTimedOut()) return res.status(504).json({ error: FORECAST_TIME_LIMIT_ERROR });
        if (!desktop && !providerConnected())
          return res.status(403).json({ error: "AGENT_KEY_REQUIRED: reconnect before continuing this forecast." });
        if (dataset?.id !== activeDataset.id)
          return res.status(409).json({ error: "The active report history changed. Run the forecast again." });
      }
      const sku = historySkus[seriesIndex];
      const observations = historyStore.series(activeDataset.id, input.store, sku);
      const rates = buildTrainingVelocityRates(observations, input.store, originDates);
      if (rates.status === "limits-exceeded" || trainingRates.length + rates.rows.length > MAX_VELOCITY_RATE_ROWS) {
        ratesLimitExceeded = true;
        break;
      }
      trainingRates.push(...rates.rows);
    }
    if (ratesLimitExceeded) {
      residualProfile = { ...residualProfile, status: "limits-exceeded" };
    } else {
      const profile = summarizeResidualProfiles(trainingRates, profileResiduals);
      const upperBoundRows = summarizePrequentialUpperBounds(trainingRates, profileResiduals);
      const horizonUpperBoundRows = summarizePrequentialHorizonUpperBounds(
        trainingRates,
        profileResiduals,
        horizonDays,
      );
      profileTrainingRates = trainingRates;
      profileHorizonUpperBoundRows = horizonUpperBoundRows;
      residualProfile = {
        status: profile.matchedResidualRows ? "scored" : "no-matching-training-history",
        ...profile,
        upperBoundRows,
        horizonUpperBoundRows,
        minimumCalibrationOrigins: MIN_PREQUENTIAL_ORIGINS,
        minimumTestOrigins: MIN_PREQUENTIAL_ORIGINS,
      };
    }
  }
  let currentTrainingRates: ReturnType<typeof buildTrainingVelocityRates>["rows"] = [];
  let currentRatesReady = profileTrainingRates.length > 0 && residualProfile.status === "scored";
  if (currentRatesReady) {
    for (let seriesIndex = 0; seriesIndex < historySkus.length; seriesIndex += 1) {
      if (seriesIndex > 0 && seriesIndex % 32 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (req.aborted || res.destroyed) return;
        if (isTimedOut()) return res.status(504).json({ error: FORECAST_TIME_LIMIT_ERROR });
        if (!desktop && !providerConnected()) return res.status(403).json({ error: "AGENT_KEY_REQUIRED: reconnect before continuing this forecast." });
        if (dataset?.id !== activeDataset.id) return res.status(409).json({ error: "The active report history changed. Run the forecast again." });
      }
      const sku = historySkus[seriesIndex];
      const rates = buildTrainingVelocityRates(historyStore.series(activeDataset.id, input.store, sku), input.store, [currentOriginDate]);
      if (rates.status === "limits-exceeded" || currentTrainingRates.length + rates.rows.length > MAX_VELOCITY_RATE_ROWS) {
        currentRatesReady = false;
        currentTrainingRates = [];
        break;
      }
      currentTrainingRates.push(...rates.rows);
    }
  }
  const riskTrainingRates = [...profileTrainingRates, ...currentTrainingRates];
  const riskTargets = results.flatMap((result) => result.modelSelection.model && result.modelSelection.seasonalPeriodDays
    ? [{ sku: result.sku, model: result.modelSelection.model, seasonalPeriodDays: result.modelSelection.seasonalPeriodDays }]
    : []);
  const riskMargins = currentRatesReady
    ? estimateCurrentHorizonDemandMargins(riskTrainingRates, profileResiduals, profileHorizonUpperBoundRows, {
        store: input.store, targets: riskTargets, currentOriginDate, horizonDays,
      })
    : new Map();
  for (let seriesIndex = 0; seriesIndex < results.length; seriesIndex += 1) {
    if (seriesIndex > 0 && seriesIndex % 16 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (req.aborted || res.destroyed) return;
      if (isTimedOut()) return res.status(504).json({ error: FORECAST_TIME_LIMIT_ERROR });
      if (!desktop && !providerConnected()) return res.status(403).json({ error: "AGENT_KEY_REQUIRED: reconnect before continuing this forecast." });
      if (dataset?.id !== activeDataset.id) return res.status(409).json({ error: "The active report history changed. Run the forecast again." });
    }
    const result = results[seriesIndex];
    const observations = historyStore.series(activeDataset.id, input.store, result.sku);
    const selectedModel = result.modelSelection.model;
    const selectedPeriod = result.modelSelection.seasonalPeriodDays;
    const margin = selectedModel && selectedPeriod
      ? riskMargins.get(JSON.stringify([input.store, result.sku, selectedModel, String(selectedPeriod)])) ?? null
      : null;
    orderPlans.push(forecastOrderPlan(
      observations,
      activeDataset.stocks,
      result,
      input.settings,
      forecastToday,
      activeDataset.inboundReceipts ?? [],
      margin,
      {
        profile: calendarEventScenarioProfile,
        lookup: calendarEventLookup,
        originDate: currentOriginDate,
      },
    ));
  }
  const exposedPromotionRows = promotionRows
    .filter((row) => row.promotionDays > 0)
    .sort(
      (a, b) =>
        b.candidateEvents - a.candidateEvents || a.sku.localeCompare(b.sku),
    );
  const promotionRowsWithExposure = exposedPromotionRows.slice(0, 500);
  const promotionCounts = promotionRows.reduce(
    (total, row) => {
      total.promotionDays += row.promotionDays;
      total.candidateEvents += row.candidateEvents;
      total.completeEvents += row.completeEvents;
      total.eligibleEvents += row.eligibleEvents;
      total.excludedEvents += row.excludedEvents;
      total.scoredEventDays += row.scoredEventDays;
      total.seriesWithPromotion += row.promotionDays > 0 ? 1 : 0;
      total.excludedByReason["censored-campaign-boundary"] +=
        row.excludedByReason["censored-campaign-boundary"];
      total.excludedByReason["unclean-campaign-days"] +=
        row.excludedByReason["unclean-campaign-days"];
      total.excludedByReason["insufficient-clean-prehistory"] +=
        row.excludedByReason["insufficient-clean-prehistory"];
      return total;
    },
    {
      promotionDays: 0,
      candidateEvents: 0,
      completeEvents: 0,
      eligibleEvents: 0,
      excludedEvents: 0,
      scoredEventDays: 0,
      seriesWithPromotion: 0,
      excludedByReason: {
        "censored-campaign-boundary": 0,
        "unclean-campaign-days": 0,
        "insufficient-clean-prehistory": 0,
      },
    },
  );
  const aggregatePromotionMetrics = (
    key: "noUplift" | "genericUplift",
  ): PromotionErrorMetrics | null => {
    if (!promotionCounts.scoredEventDays) return null;
    const totals = promotionRows.reduce(
      (result, row) => {
        const metrics = row[key];
        if (metrics) {
          result.absolute += metrics.maePerDay * row.scoredEventDays;
          result.signed += metrics.biasPerDay * row.scoredEventDays;
          result.days += row.scoredEventDays;
        }
        return result;
      },
      { absolute: 0, signed: 0, days: 0 },
    );
    return totals.days
      ? { maePerDay: totals.absolute / totals.days, biasPerDay: totals.signed / totals.days }
      : null;
  };
  const noUplift = aggregatePromotionMetrics("noUplift");
  const genericUplift = aggregatePromotionMetrics("genericUplift");
  const promotionProfile: PromotionHistoryProfile = {
    status:
      promotionCounts.promotionDays === 0
        ? "no-promotion-days"
        : promotionCounts.completeEvents === 0
          ? "no-complete-events"
          : promotionCounts.eligibleEvents === 0
            ? "no-scoreable-events"
            : "scored",
    upliftFactor: input.settings.uplift,
    historyDays: promotionRows.reduce((total, row) => total + row.historyDays, 0),
    totalSeries,
    shownSeries: promotionRowsWithExposure.length,
    rowsTruncated: exposedPromotionRows.length > promotionRowsWithExposure.length,
    ...promotionCounts,
    meanPreEventUnitsPerDay:
      promotionCounts.scoredEventDays > 0
        ? promotionRows.reduce(
            (total, row) =>
              total +
              (row.meanPreEventUnitsPerDay ?? 0) * row.scoredEventDays,
            0,
          ) / promotionCounts.scoredEventDays
        : null,
    noUplift,
    genericUplift,
    maeDifference:
      noUplift && genericUplift
        ? genericUplift.maePerDay - noUplift.maePerDay
        : null,
    rows: promotionRowsWithExposure,
  };
  if (isTimedOut()) return res.status(504).json({ error: FORECAST_TIME_LIMIT_ERROR });
  res.json({
    store: input.store,
    horizonDays,
    seasonalPeriodDays: input.seasonalPeriodDays === "auto" ? null : input.seasonalPeriodDays,
    seasonalPeriodMode: input.seasonalPeriodDays === "auto" ? "auto" : "fixed",
    totalSeries,
    shownSeries: results.length,
    truncated: totalSeries > results.length,
    results,
    orderPlans,
    historyCoverage: summarizeForecastHistoryCoverageSkus(
      input.store,
      historySkus,
      activeDataset.stocks,
    ),
    residualProfile,
    promotionProfile,
  });
});
app.post("/api/forecast/panel-backtest", async (req, res) => {
  if (!dataset) return res.status(400).json({ error: "Load reports first." });
  const input = z.object({ settings: settingsSchema }).strict().parse(req.body);
  const horizonDays = input.settings.lead + input.settings.coverage + input.settings.safety;
  if (horizonDays < 1 || horizonDays > 90)
    return res.status(400).json({
      error: "Forecast horizon must be from 1 to 90 lead, coverage and safety days.",
    });
  try {
    res.json(await runGlobalForecastBacktest(
      () => historyStore.iterateSeries(dataset!.id),
      { horizonDays, minimumOuterOrigins: 8, calendar: dataset.calendar ?? [], assortment: dataset.assortment ?? [] },
      runForecastModelWorker,
    ));
  } catch (error) {
    const unavailable = error instanceof ForecastWorkerUnavailableError;
    res.status(unavailable ? 503 : 422).json({
      error: unavailable
        ? error.message
        : "The diagnostic forecast could not be built from this history.",
    });
  }
});
app.post("/api/forecast/calendar-placebo/start", (req, res) => {
  if (!dataset) return res.status(400).json({ error: "Load reports first." });
  const input = z.object({ settings: settingsSchema }).strict().parse(req.body);
  const horizonDays = input.settings.lead + input.settings.coverage + input.settings.safety;
  if (horizonDays < 1 || horizonDays > 90)
    return res.status(400).json({ error: "Forecast horizon must be from 1 to 90 days." });
  try {
    if (!historyStore.hasHistory(dataset.id))
      return res.status(409).json({ error: "Import historical sales before running this experiment." });
    const activeDataset = dataset;
    return res.status(202).json(calendarPlaceboJobs.start(
      activeDataset,
      horizonDays,
      () => historyStore.iterateSeries(activeDataset.id),
    ));
  } catch (error) {
    return res.status(409).json({ error: error instanceof Error ? error.message : "Could not start the experiment." });
  }
});
app.get("/api/forecast/calendar-placebo/:id", (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const job = calendarPlaceboJobs.get(id);
  return job ? res.json(job) : res.status(404).json({ error: "This experiment is no longer available. Reports may have changed." });
});
app.post("/api/forecast/calendar-placebo/:id/cancel", (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const cancelled = calendarPlaceboJobs.cancel(id);
  return cancelled ? res.json({ cancelled: true }) : res.status(409).json({ error: "This experiment is no longer running." });
});
const diagnosticSchema = querySchema.extend({
  list: z.enum(["regular", "lto"]),
  language: z.enum(["en", "zh-CN"]).default("en"),
  retry: z.boolean().default(false),
});
app.post("/api/diagnostics", (req, res) => {
  if (!dataset) return res.status(400).json({ error: "Load reports first." });
  const { store, settings, list, language, retry } = diagnosticSchema.parse(
    req.body,
  );
  if (rejectUnknownDatasetStore(res, store)) return;
  res.json(
    diagnostics.start({ dataset, store, settings, list, language }, retry),
  );
});
app.get("/api/diagnostics/:id", (req, res) => {
  const job = diagnostics.get(req.params.id);
  if (!job)
    return res.status(404).json({
      error: "Diagnostic is no longer available. Reports may have changed.",
    });
  res.json(job);
});
app.post("/api/agent/provider/models", async (req, res) => {
  z.object({}).strict().parse(req.body);
  res.setHeader("Cache-Control", "no-store");
  res.json(await discoverBadlands());
});
app.post("/api/agent/provider/disconnect", (_req, res) => {
  clearAgentSessions();
  diagnostics.clear();
  calendarPlaceboJobs.clear();
  res.json(disconnectProvider());
});
app.post("/api/agent/provider", (req, res) => {
  if (agentBusy)
    return res.status(409).json({ error: "Wait for the analysis to finish." });
  const input = z
    .object({
      provider: z.enum(["runtime", "badlands"]),
      model: z.string().max(160).optional(),
    })
    .strict()
    .parse(req.body);
  const state = selectProvider(input);
  diagnostics.clear();
  calendarPlaceboJobs.clear();
  res.setHeader("Cache-Control", "no-store");
  res.json(state);
});
app.post("/api/agent/permissions", async (req, res) => {
  const permission = z
    .object({ allowUploadedReports: z.boolean() })
    .strict()
    .parse(req.body);
  if (savingPermissions)
    return res.status(409).json({ error: "A permission update is already in progress; try again." });
  savingPermissions = true;
  consentRevision = Symbol();
  clearAgentSessions();
  allowUploadedReports = false;
  agentRequest?.abort();
  diagnostics.clear();
  calendarPlaceboJobs.clear();
  try {
    const tmp = permissionsPath + ".tmp";
    await writeFile(tmp, JSON.stringify(permission));
    await rename(tmp, permissionsPath);
    allowUploadedReports = permission.allowUploadedReports;
    res.json({ allowUploadedReports });
  } finally {
    savingPermissions = false;
  }
});
app.post("/api/decision", async (req, res) => {
  if (!dataset) return res.status(400).json({ error: "Load reports first." });
  const { store, settings } = querySchema.parse(req.body);
  if (rejectUnknownDatasetStore(res, store)) return;
  const id = z.string().parse(req.body.id);
  const d = z
    .object({
      action: z.enum(["buy", "transfer", "wait", "no-action"]),
      cases: z.number().int().min(0).max(10000),
      donor: z.string().max(60),
      note: z.string().max(1000),
    })
    .strict()
    .parse(req.body.decision);
  const r = calculate(dataset, store, settings).find((r) => r.id === id);
  if (!r)
    return res
      .status(409)
      .json({ error: "Calculation changed; reopen the row." });
  if (
    d.action === "buy" &&
    r.list === "lto" &&
    r.start &&
    r.start > new Date().toISOString().slice(0, 10)
  )
    return res.status(400).json({
      error:
        "Future offer is planning only; wait until its reported start date before using that price.",
    });
  if (["buy", "transfer"].includes(d.action)) {
    const conflict = calculate(dataset, store, settings).find(
      (other) =>
        other.id !== id &&
        other.sku === r.sku &&
        ["buy", "transfer"].includes(decisions[other.id]?.action),
    );
    if (conflict)
      return res.status(400).json({
        error:
          "This SKU already has an actionable decision in the other list. Consolidate the draft to avoid double ordering.",
      });
  }
  if (r.blocked && ["buy", "transfer"].includes(d.action))
    return res.status(400).json({
      error: "Resolve critical data before saving a purchase or transfer.",
    });
  if (["wait", "no-action"].includes(d.action) && d.cases !== 0)
    return res
      .status(400)
      .json({ error: "Wait and no-action decisions must use zero cases." });
  if (["buy", "transfer"].includes(d.action) && d.cases === 0)
    return res.status(400).json({ error: "Choose a positive quantity." });
  if (
    d.action === "buy" &&
    (d.cases < r.stock.moq! || d.cases % r.stock.increment! !== 0)
  )
    return res
      .status(400)
      .json({ error: "Purchase quantity must meet MOQ and case increment." });
  if (d.action === "transfer") {
    const donor = r.donors.find((s) => s.store === d.donor);
    if (!donor || donor.cases === null || d.cases > donor.cases)
      return res.status(400).json({
        error:
          "Transfer exceeds donor reserve or reference data is unavailable.",
      });
  }
  if ((d.cases !== r.cases || d.action !== r.action) && !d.note.trim())
    return res.status(400).json({ error: "Add a reason for an override." });
  const nextDecisions = {
    ...decisions,
    [id]: { ...d, updatedAt: new Date().toISOString() },
  };
  const releaseCommit = workspaceCommitGate.tryAcquire();
  if (!releaseCommit)
    return res.status(409).json({ error: "A workspace update is already in progress." });
  try {
    await persist(dataset, nextDecisions);
    decisions = nextDecisions;
    res.json({ decisions });
  } finally {
    releaseCommit();
  }
});
app.post("/api/export", (req, res) => {
  const { store, settings } = querySchema.parse(req.body);
  if (rejectUnknownDatasetStore(res, store)) return;
  const rows = dataset ? calculate(dataset, store, settings) : [];
  res.type("text/csv").send(exportCsv(rows, decisions));
});
app.post("/api/report", (req, res) => {
  const { store, settings } = querySchema.parse(req.body);
  if (rejectUnknownDatasetStore(res, store)) return;
  const rows = dataset ? calculate(dataset, store, settings) : [];
  res.json({ store, date: new Date().toISOString().slice(0, 10), rows: reviewedReportRows(store, rows, decisions) });
});
app.post("/api/reset", async (_req, res) => {
  if (agentBusy)
    return res.status(409).json({ error: "Wait for the analysis to finish." });
  const releaseCommit = workspaceCommitGate.tryAcquire();
  if (!releaseCommit)
    return res.status(409).json({ error: "A workspace update is already in progress." });
  try {
    await persist(null, {});
    diagnostics.clear();
    calendarPlaceboJobs.clear();
    dataset = null;
    decisions = {};
    version++;
    summarizeHistory(null);
    res.json(workspacePayload());
  } finally {
    releaseCommit();
  }
});
app.post("/api/agent", async (req, res) => {
  if (!dataset)
    return res
      .status(400)
      .json({ error: "Load reports before requesting analysis." });
  if (agentBusy)
    return res.status(429).json({ error: "An analysis is already running." });
  const { store, settings } = querySchema.parse(req.body);
  if (rejectUnknownDatasetStore(res, store)) return;
  const { list, question, threadId, language } = z
    .object({
      mode: z.literal("live"),
      list: z.enum(["regular", "lto"]),
      question: z.string().min(1).max(1000),
      threadId: z.string().nullable(),
      language: z.enum(["en", "zh-CN"]).default("en"),
    })
    .parse(req.body);
  agentBusy = true;
  const currentVersion = version;
  const currentConsent = consentRevision;
  const request = new AbortController();
  agentRequest = request;
  try {
    const result = await liveAnalysis(
      dataset,
      store,
      settings,
      list,
      question,
      threadId,
      language,
      {
        allowUploaded: allowUploadedReports,
        signal: request.signal,
        assertAccess: () => {
          if (version !== currentVersion || consentRevision !== currentConsent) {
            request.abort();
            throw new Error("AGENT_CANCELLED: reports or analysis permission changed; start a new analysis.");
          }
        },
      },
    );
    if (version !== currentVersion)
      return res
        .status(409)
        .json({ error: "Dataset changed during analysis; run again." });
    assertAgentResultCurrent(result);
    res.json(result);
  } finally {
    agentBusy = false;
    if (agentRequest === request) agentRequest = null;
  }
});
app.use("/api", (_req, res) =>
  res.status(404).json({ error: "Unknown API route." }),
);
app.use(
  (
    error: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    res.status(error instanceof z.ZodError ? 400 : 422).json({
      error:
        error instanceof z.ZodError
          ? `Invalid input: ${error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`
          : error instanceof Error
            ? error.message
            : "Request failed.",
    });
  },
);
httpServer.listen(port, "127.0.0.1", () => {
  const address = httpServer.address();
  if (!address || typeof address === "string")
    throw new Error("Local server address is unavailable.");
  console.log("READY " + address.port);
});
