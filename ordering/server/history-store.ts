import type { Decision, Dataset, DemandObservation } from "../src/domain.js";

const { DatabaseSync: DatabaseSyncCtor } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
type DatabaseSyncInstance = InstanceType<typeof DatabaseSyncCtor>;

export interface SavedWorkspace {
  dataset: Dataset | null;
  decisions: Record<string, Decision>;
}

export interface CandidateDemandRow {
  row: DemandObservation;
  sourceId: string;
}

export class DuplicateCandidateDemandError extends Error {
  constructor(readonly sourceId: string | null, readonly row: DemandObservation) {
    super(`Duplicate across reports: history:${row.store}:${row.sku}:${row.date}.`);
    this.name = "DuplicateCandidateDemandError";
  }
}

interface HistoryDbRow {
  store: string;
  sku: string;
  name: string;
  category: string;
  sale_date: string;
  units_sold: number;
  stockout: number | null;
  promotion: number | null;
}

function observation(row: HistoryDbRow): DemandObservation {
  return {
    store: row.store,
    sku: row.sku,
    name: row.name,
    category: row.category,
    date: row.sale_date,
    unitsSold: row.units_sold,
    stockout: row.stockout === null ? null : row.stockout === 1,
    promotion: row.promotion === null ? null : row.promotion === 1,
  };
}

/**
 * Local durable workspace storage. Report metadata remains a compact JSON
 * document; dated demand rows are normalized in SQLite so draft saves never
 * rewrite the sales history. The database transaction makes dataset
 * replacement and decision reset one atomic activation.
 */
export class HistoryStore {
  private readonly db: DatabaseSyncInstance;

  constructor(path: string) {
    this.db = new DatabaseSyncCtor(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        dataset_id TEXT,
        dataset_json TEXT,
        decisions_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS demand_history (
        dataset_id TEXT NOT NULL,
        store TEXT NOT NULL,
        sku TEXT NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        sale_date TEXT NOT NULL,
        units_sold REAL NOT NULL CHECK (units_sold >= 0),
        stockout INTEGER CHECK (stockout IN (0, 1) OR stockout IS NULL),
        promotion INTEGER CHECK (promotion IN (0, 1) OR promotion IS NULL),
        PRIMARY KEY (dataset_id, store, sku, sale_date)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS demand_history_by_store_sku_date
        ON demand_history(dataset_id, store, sku, sale_date);
      CREATE INDEX IF NOT EXISTS demand_history_by_store_date
        ON demand_history(dataset_id, store, sale_date);
      CREATE TABLE IF NOT EXISTS history_import_candidates (
        dataset_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS history_sources (
        dataset_id TEXT NOT NULL,
        store TEXT NOT NULL,
        sku TEXT NOT NULL,
        sale_date TEXT NOT NULL,
        source_id TEXT NOT NULL,
        PRIMARY KEY (dataset_id, store, sku, sale_date)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS candidate_history_sources (
        dataset_id TEXT NOT NULL,
        store TEXT NOT NULL,
        sku TEXT NOT NULL,
        sale_date TEXT NOT NULL,
        source_id TEXT NOT NULL,
        PRIMARY KEY (dataset_id, store, sku, sale_date)
      ) WITHOUT ROWID;
      PRAGMA user_version = 3;
    `);
    // Upgrade workspaces created while source mappings were candidate-only.
    this.db.exec(`
      INSERT OR IGNORE INTO history_sources (dataset_id, store, sku, sale_date, source_id)
      SELECT dataset_id, store, sku, sale_date, source_id FROM candidate_history_sources;
      DROP TABLE candidate_history_sources;
    `);
  }

  load(): SavedWorkspace | null {
    const saved = this.db.prepare(`
      SELECT dataset_id, dataset_json, decisions_json
      FROM workspace_state WHERE singleton = 1
    `).get() as { dataset_id: string | null; dataset_json: string | null; decisions_json: string } | undefined;
    if (!saved) return null;
    let dataset: Dataset | null = null;
    if (saved.dataset_id !== null && saved.dataset_json !== null) {
      const metadata = JSON.parse(saved.dataset_json) as Omit<Dataset, "history">;
      const history = this.db.prepare(`
        SELECT store, sku, name, category, sale_date, units_sold, stockout, promotion
        FROM demand_history WHERE dataset_id = ?
        ORDER BY store, sku, sale_date
      `).all(saved.dataset_id) as unknown as HistoryDbRow[];
      dataset = {
        ...metadata,
        history: history.map(observation),
      };
    }
    return { dataset, decisions: JSON.parse(saved.decisions_json) as Record<string, Decision> };
  }

  /** Reads workspace metadata and drafts without hydrating dated history. */
  loadMetadata(): SavedWorkspace | null {
    const saved = this.db.prepare(`
      SELECT dataset_id, dataset_json, decisions_json
      FROM workspace_state WHERE singleton = 1
    `).get() as { dataset_id: string | null; dataset_json: string | null; decisions_json: string } | undefined;
    if (!saved) return null;
    const dataset = saved.dataset_id !== null && saved.dataset_json !== null
      ? JSON.parse(saved.dataset_json) as Dataset
      : null;
    return {
      dataset: dataset ? { ...dataset, history: [] } : null,
      decisions: JSON.parse(saved.decisions_json) as Record<string, Decision>,
    };
  }

  /** Iterates one bounded SKU series at a time in store/SKU/date order. */
  *iterateSeries(datasetId: string, store?: string): IterableIterator<DemandObservation[]> {
    const statement = this.db.prepare(store === undefined ? `
      SELECT store, sku, name, category, sale_date, units_sold, stockout, promotion
      FROM demand_history WHERE dataset_id = ?
      ORDER BY store, sku, sale_date
    ` : `
      SELECT store, sku, name, category, sale_date, units_sold, stockout, promotion
      FROM demand_history WHERE dataset_id = ? AND store = ?
      ORDER BY sku, sale_date
    `);
    const rows = (store === undefined ? statement.iterate(datasetId) : statement.iterate(datasetId, store)) as IterableIterator<HistoryDbRow>;
    let series: DemandObservation[] = [];
    let key: string | null = null;
    for (const dbRow of rows) {
      const row = observation(dbRow);
      const nextKey = JSON.stringify([row.store, row.sku]);
      if (key !== null && nextKey !== key) {
        yield series;
        series = [];
      }
      key = nextKey;
      series.push(row);
    }
    if (series.length) yield series;
  }

  stores(datasetId: string): string[] {
    return (this.db.prepare(`
      SELECT DISTINCT store FROM demand_history WHERE dataset_id = ? ORDER BY store
    `).all(datasetId) as Array<{ store: string }>).map((row) => row.store);
  }

  skus(datasetId: string, store: string): string[] {
    return (this.db.prepare(`
      SELECT DISTINCT sku FROM demand_history WHERE dataset_id = ? AND store = ? ORDER BY sku
    `).all(datasetId, store) as Array<{ sku: string }>).map((row) => row.sku);
  }

  historyRowCount(datasetId: string, store: string): number {
    const result = this.db.prepare(`
      SELECT COUNT(*) AS row_count FROM demand_history WHERE dataset_id = ? AND store = ?
    `).get(datasetId, store) as { row_count: number };
    return result.row_count;
  }

  series(datasetId: string, store: string, sku: string): DemandObservation[] {
    const rows = this.db.prepare(`
      SELECT store, sku, name, category, sale_date, units_sold, stockout, promotion
      FROM demand_history WHERE dataset_id = ? AND store = ? AND sku = ?
      ORDER BY sale_date
    `).all(datasetId, store, sku) as unknown as HistoryDbRow[];
    return rows.map(observation);
  }

  historySource(datasetId: string, store: string, sku: string, date: string): string | null {
    const row = this.db.prepare(`
      SELECT source_id FROM history_sources
      WHERE dataset_id = ? AND store = ? AND sku = ? AND sale_date = ?
    `).get(datasetId, store, sku, date) as { source_id: string } | undefined;
    return row?.source_id ?? null;
  }

  hasStore(datasetId: string, store: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 AS found FROM demand_history WHERE dataset_id = ? AND store = ? LIMIT 1
    `).get(datasetId, store));
  }

  loadHistory(datasetId: string): DemandObservation[] {
    const rows = this.db.prepare(`
      SELECT store, sku, name, category, sale_date, units_sold, stockout, promotion
      FROM demand_history WHERE dataset_id = ?
      ORDER BY store, sku, sale_date
    `).all(datasetId) as unknown as HistoryDbRow[];
    return rows.map(observation);
  }

  hasHistory(datasetId: string): boolean {
    return this.db.prepare(`
      SELECT 1 AS present FROM demand_history WHERE dataset_id = ? LIMIT 1
    `).get(datasetId) !== undefined;
  }

  beginHistoryCandidate(datasetId: string): void {
    this.db.prepare(`
      INSERT INTO history_import_candidates (dataset_id, created_at) VALUES (?, ?)
    `).run(datasetId, new Date().toISOString());
  }

  stageCandidateHistory(datasetId: string, rows: CandidateDemandRow[]): void {
    if (!rows.length) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("SELECT 1 FROM history_import_candidates WHERE dataset_id = ?").get(datasetId))
        throw new Error("History import candidate is no longer active.");
      const insertHistory = this.db.prepare(`
        INSERT INTO demand_history
          (dataset_id, store, sku, name, category, sale_date, units_sold, stockout, promotion)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertSource = this.db.prepare(`
        INSERT INTO history_sources (dataset_id, store, sku, sale_date, source_id)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const { row, sourceId } of rows) {
        try {
          insertHistory.run(
            datasetId, row.store, row.sku, row.name, row.category, row.date,
            row.unitsSold, row.stockout === null ? null : Number(row.stockout),
            row.promotion === null ? null : Number(row.promotion),
          );
          insertSource.run(datasetId, row.store, row.sku, row.date, sourceId);
        } catch (error) {
          const prior = this.db.prepare(`
            SELECT source_id FROM history_sources
            WHERE dataset_id = ? AND store = ? AND sku = ? AND sale_date = ?
          `).get(datasetId, row.store, row.sku, row.date) as { source_id: string } | undefined;
          if (prior) throw new DuplicateCandidateDemandError(prior.source_id, row);
          throw error;
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Atomically makes already-staged rows and their compact metadata current. */
  activateHistoryCandidate(dataset: Dataset, decisions: Record<string, Decision>): string | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("SELECT 1 FROM history_import_candidates WHERE dataset_id = ?").get(dataset.id))
        throw new Error("History import candidate is no longer active.");
      const current = this.db.prepare("SELECT dataset_id FROM workspace_state WHERE singleton = 1")
        .get() as { dataset_id: string | null } | undefined;
      const metadata = JSON.stringify({ ...dataset, history: undefined });
      this.db.prepare(`
        INSERT INTO workspace_state (singleton, dataset_id, dataset_json, decisions_json)
        VALUES (1, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          dataset_id = excluded.dataset_id,
          dataset_json = excluded.dataset_json,
          decisions_json = excluded.decisions_json
      `).run(dataset.id, metadata, JSON.stringify(decisions));
      this.db.prepare("DELETE FROM history_import_candidates WHERE dataset_id = ?").run(dataset.id);
      this.db.exec("COMMIT");
      return current?.dataset_id ?? null;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Removes failed candidates without changing the active workspace. */
  discardHistoryCandidate(datasetId: string): void {
    const active = this.db.prepare("SELECT dataset_id FROM workspace_state WHERE singleton = 1")
      .get() as { dataset_id: string | null } | undefined;
    if (active?.dataset_id === datasetId) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM history_sources WHERE dataset_id = ?").run(datasetId);
      this.db.prepare("DELETE FROM demand_history WHERE dataset_id = ?").run(datasetId);
      this.db.prepare("DELETE FROM history_import_candidates WHERE dataset_id = ?").run(datasetId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Cleans abandoned/inactive candidate IDs after process restart. */
  cleanupInactiveHistory(): void {
    const active = this.db.prepare("SELECT dataset_id FROM workspace_state WHERE singleton = 1")
      .get() as { dataset_id: string | null } | undefined;
    if (active?.dataset_id === null || active?.dataset_id === undefined) {
      this.db.exec("DELETE FROM demand_history; DELETE FROM history_sources; DELETE FROM history_import_candidates;");
      return;
    }
    this.db.prepare("DELETE FROM history_sources WHERE dataset_id <> ?").run(active.dataset_id);
    this.db.prepare("DELETE FROM history_import_candidates WHERE dataset_id <> ?").run(active.dataset_id);
    this.db.prepare("DELETE FROM demand_history WHERE dataset_id <> ?").run(active.dataset_id);
  }

  /** Deletes one retired dataset in bounded chunks after a successful pointer switch. */
  async removeHistoryDataset(datasetId: string, chunkSize = 5000): Promise<void> {
    while (true) {
      const result = this.db.prepare(`
        DELETE FROM demand_history
        WHERE dataset_id = ? AND (store, sku, sale_date) IN (
          SELECT store, sku, sale_date FROM demand_history WHERE dataset_id = ? LIMIT ?
        )
      `).run(datasetId, datasetId, chunkSize);
      if (Number(result.changes) === 0) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    this.db.prepare("DELETE FROM history_sources WHERE dataset_id = ?").run(datasetId);
    this.db.prepare("DELETE FROM history_import_candidates WHERE dataset_id = ?").run(datasetId);
  }

  save(dataset: Dataset | null, decisions: Record<string, Decision>): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare(`
        SELECT dataset_id, dataset_json FROM workspace_state WHERE singleton = 1
      `).get() as { dataset_id: string | null; dataset_json: string | null } | undefined;
      const datasetChanged = current?.dataset_id !== (dataset?.id ?? null);
      if (datasetChanged) {
        if (current?.dataset_id !== null && current?.dataset_id !== undefined) {
          this.db.prepare("DELETE FROM demand_history WHERE dataset_id = ?").run(current.dataset_id);
          this.db.prepare("DELETE FROM history_sources WHERE dataset_id = ?").run(current.dataset_id);
        }
        if (dataset) {
          const insert = this.db.prepare(`
            INSERT INTO demand_history
              (dataset_id, store, sku, name, category, sale_date, units_sold, stockout, promotion)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const row of dataset.history ?? []) {
            insert.run(
              dataset.id,
              row.store,
              row.sku,
              row.name,
              row.category,
              row.date,
              row.unitsSold,
              row.stockout === null ? null : Number(row.stockout),
              row.promotion === null ? null : Number(row.promotion),
            );
          }
        }
      }
      let datasetJson = current?.dataset_json ?? null;
      if (datasetChanged && dataset)
        datasetJson = JSON.stringify({ ...dataset, history: undefined });
      this.db.prepare(`
        INSERT INTO workspace_state (singleton, dataset_id, dataset_json, decisions_json)
        VALUES (1, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          dataset_id = excluded.dataset_id,
          dataset_json = excluded.dataset_json,
          decisions_json = excluded.decisions_json
      `).run(dataset?.id ?? null, datasetJson, JSON.stringify(decisions));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
