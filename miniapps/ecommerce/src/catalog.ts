import { factKeys, fields, type RecordData, type Facts, type Product, type Review } from "./types";

interface StorageBridge {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<unknown>;
}

const indexKey = "catalog:v1";
export type Status = "incomplete" | "pending" | "approved";
export type Head = Pick<RecordData, "id" | "revision" | "updatedAt"> & {
  token: string;
  sku: string;
  name: string;
  status: Status;
};
type Version = Pick<Product, "language"> & { head: Head; previous: Head | null; review: Review };

export function create(product?: Product): RecordData {
  return {
    id: crypto.randomUUID(),
    revision: 0,
    updatedAt: new Date().toISOString(),
    facts: product ? { ...product.facts } : (Object.fromEntries(factKeys.map((k) => [k, ""])) as Facts),
    listing: product ? { ...product.listing } : { title: "", bullets: "", description: "" },
    language: product?.language ?? "en",
    review: { links: {}, decisions: [], suggestions: [] },
  };
}

function validateHead(head: Head) {
  if (
    !head ||
    !head.token ||
    !head.id ||
    !Number.isInteger(head.revision) ||
    typeof head.sku !== "string" ||
    typeof head.name !== "string"
  )
    throw new Error("Invalid catalog");
}

export class Catalog {
  constructor(private storage: StorageBridge) {}
  heads: Head[] = [];

  private async readIndex() {
    const data = await this.storage.get<Head[]>(indexKey);
    if (data === null) return [];
    if (!Array.isArray(data)) throw new Error("Invalid catalog");
    data.forEach(validateHead);
    return data;
  }

  async open() {
    this.heads = await this.readIndex();
  }

  async latest(id: string) {
    return (await this.readIndex()).find((h) => h.id === id);
  }

  async read(head: Head) {
    validateHead(head);
    const base = "product:" + head.token;
    const [facts, listing, v] = await Promise.all([
      this.storage.get<Facts>(base + ":facts"),
      this.storage.get<Product["listing"]>(base + ":listing"),
      this.storage.get<Version>(base + ":review"),
    ]);
    if (
      !facts ||
      !listing ||
      !v ||
      v.head.token !== head.token ||
      v.head.id !== head.id ||
      v.head.revision !== head.revision ||
      factKeys.some((k) => typeof facts[k] !== "string") ||
      fields.some((k) => typeof listing[k] !== "string") ||
      !v.review.links ||
      !Array.isArray(v.review.suggestions) ||
      !Array.isArray(v.review.decisions)
    )
      throw new Error("Incomplete product");
    const record: RecordData = {
      id: head.id,
      revision: head.revision,
      updatedAt: head.updatedAt,
      language: v.language,
      facts,
      listing,
      review: v.review,
    };
    return { record, previous: v.previous };
  }

  // Publish a new pointer only after all the pieces of this revision are durable.
  // A retry uses a new token, never a previously published version's keys.
  async save(data: RecordData, status: Status): Promise<Head> {
    const previous = this.heads.find((h) => h.id === data.id) ?? null;
    if ((previous?.revision ?? 0) !== data.revision) throw new Error("Stale revision");
    const head: Head = {
      id: data.id,
      revision: data.revision + 1,
      updatedAt: new Date().toISOString(),
      token: crypto.randomUUID(),
      name: data.facts.name.trim(),
      sku: data.facts.sku.trim(),
      status,
    };
    const base = "product:" + head.token;
    const version: Version = { language: data.language, head, previous, review: data.review };
    await this.storage.set(base + ":facts", data.facts);
    await this.storage.set(base + ":listing", data.listing);
    await this.storage.set(base + ":review", version);
    const latest = await this.readIndex();
    if ((latest.find((h) => h.id === head.id)?.token ?? null) !== (previous?.token ?? null))
      throw new Error("Concurrent revision");
    const next = [head, ...latest.filter((h) => h.id !== head.id)];
    await this.storage.set(indexKey, next);
    this.heads = next;
    return head;
  }
}
