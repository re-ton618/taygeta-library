import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { loadConfig, type Config } from "../src/config";
import { AppError } from "../src/errors";
import { candidateId, canonicalize, sha256, validateId } from "../src/identity";
import { createLogger } from "../src/logger";
import type { CreateResult, ShareRepository } from "../src/repository";
import { generateSlug, validateShareDocument } from "../src/schema";
import type { PopularShare, ShareDocumentV2, StoredShare, ViewedShare } from "../src/types";

const validInput = {
  name: " Hero   Stats ",
  profile: {
    version: 2,
    pages: [{ title: " NA Picks ", widgets: [{ id: "hero-1", type: "hero-popularity", x: 0, y: 0, w: 1, h: 13 }] }],
  },
} as const;

function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({ REDIS_URL: "redis://localhost:6379", ...overrides });
}

class MemoryRepository implements ShareRepository {
  public gets = 0;
  public available = true;
  readonly records = new Map<string, StoredShare>();
  readonly views = new Map<string, number>();

  async create(document: ShareDocumentV2): Promise<CreateResult> {
    const rawBytes = canonicalize(document).byteLength;
    const id = candidateId(await sha256(canonicalize(document)), 16);
    const existing = this.records.get(id);
    if (existing) return { ...existing, created: false };
    const metadata = { createdAt: "2026-08-16T12:00:00.000Z", rawBytes, compressedBytes: rawBytes, version: 2 as const, name: document.name, slug: generateSlug(document.name) };
    this.records.set(id, { id, document, metadata });
    return { id, document, metadata, created: true };
  }

  get(id: string): Promise<ViewedShare | null> {
    this.gets += 1;
    const record = this.records.get(id);
    if (!record) return Promise.resolve(null);
    const views = (this.views.get(id) ?? 0) + 1;
    this.views.set(id, views);
    return Promise.resolve({ ...record, views });
  }

  popular(limit: number): Promise<PopularShare[]> {
    return Promise.resolve([...this.views.entries()]
      .filter(([id, count]) => this.records.has(id) && count >= 1)
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, limit)
      .map(([id, views]) => {
        const record = this.records.get(id);
        if (!record) throw new Error("missing ranked share");
        return { id, metadata: record.metadata, views };
      }));
  }

  ping(): Promise<void> {
    if (!this.available) return Promise.reject(new Error("down"));
    return Promise.resolve();
  }

  async close(): Promise<void> {}
}

describe("validation", () => {
  test("normalizes valid documents without coercing fields", () => {
    const document = validateShareDocument(validInput);
    expect(document.name).toBe("Hero Stats");
    expect(document.profile.pages[0]?.title).toBe("NA Picks");
    expect(() => validateShareDocument({ ...validInput, extra: true })).toThrow(AppError);
    expect(() => validateShareDocument({ ...validInput, profile: { ...validInput.profile, version: "2" } })).toThrow();
  });

  test("rejects duplicate IDs, unknown widget fields, and invalid geometry", () => {
    const widget = validInput.profile.pages[0].widgets[0];
    expect(() => validateShareDocument({ name: "x", profile: { version: 2, pages: [{ title: "x", widgets: [widget, widget] }] } })).toThrow();
    expect(() => validateShareDocument({ name: "x", profile: { version: 2, pages: [{ title: "x", widgets: [{ ...widget, surprise: true }] }] } })).toThrow();
    for (const x of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, 10001]) {
      expect(() => validateShareDocument({ name: "x", profile: { version: 2, pages: [{ title: "x", widgets: [{ ...widget, x }] }] } })).toThrow();
    }
  });

  test("enforces Unicode code point limits and collection boundaries", () => {
    expect(() => validateShareDocument({ ...validInput, name: "😀".repeat(81) })).toThrow();
    expect(() => validateShareDocument({ name: "x", profile: { version: 2, pages: [] } })).toThrow();
    expect(validateShareDocument({ name: "x", profile: { version: 2, pages: [{ title: "x", widgets: [] }] } })).toBeDefined();
  });
});

describe("canonical identity and slugs", () => {
  test("sorts object keys deeply and preserves array order", async () => {
    expect(canonicalize({ z: 1, a: { y: 2, x: 1 } })).toEqual(canonicalize({ a: { x: 1, y: 2 }, z: 1 }));
    expect(await sha256(canonicalize({ a: [1, 2] }))).not.toEqual(await sha256(canonicalize({ a: [2, 1] })));
  });

  test("handles accents, separators, non-Latin names and truncation", () => {
    expect(generateSlug("  Héllo,,, World  ")).toBe("hello-world");
    expect(generateSlug("中文")).toBe("layout");
    expect(generateSlug(`${"a".repeat(39)}---more`)).toBe("a".repeat(39));
  });

  test("validates canonical Base58 IDs", async () => {
    const id = candidateId(await sha256(new TextEncoder().encode("x")), 16);
    expect(validateId(id)).toHaveLength(16);
    expect(() => validateId("0OIl")).toThrow(AppError);
  });
});

describe("HTTP service", () => {
  test("creates, deduplicates, retrieves, and ignores decorative slugs", async () => {
    const repository = new MemoryRepository();
    const app = createApp(repository, testConfig(), createLogger("error"));
    const createRequest = () => new Request("http://service/v1/shares", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:5173" }, body: JSON.stringify(validInput) });
    const first = await app.handler(createRequest());
    const firstBody = await first.json() as { id: string; created: boolean; path: string };
    expect(first.status).toBe(200);
    expect(firstBody.created).toBe(true);
    expect(firstBody.path).toBe(`/s/hero-stats-${firstBody.id}`);
    expect((await (await app.handler(createRequest())).json() as { created: boolean }).created).toBe(false);
    const retrieved = await app.handler(new Request(`http://service/v1/shares/${firstBody.id}`));
    expect(retrieved.status).toBe(200);
    const retrievedBody = await retrieved.json() as { name: string; views: number };
    expect(retrievedBody.name).toBe("Hero Stats");
    expect(retrievedBody.views).toBe(1);
  });

  test("rejects malformed IDs before repository access", async () => {
    const repository = new MemoryRepository();
    const response = await createApp(repository, testConfig(), createLogger("error")).handler(new Request("http://service/v1/shares/not-valid"));
    expect(response.status).toBe(400);
    expect(repository.gets).toBe(0);
  });

  test("enforces content type, malformed JSON, body limits, CORS and separate limits", async () => {
    const repository = new MemoryRepository();
    const config = testConfig({ MAX_BODY_BYTES: "10", RATE_LIMIT_CREATE_MAX: "1", RATE_LIMIT_READ_MAX: "1" });
    const app = createApp(repository, config, createLogger("error"), () => ({ address: "127.0.0.1" }));
    expect((await app.handler(new Request("http://service/v1/shares", { method: "POST", body: "{}" }))).status).toBe(415);
    expect((await app.handler(new Request("http://service/v1/shares", { method: "POST", headers: { "content-type": "application/json" }, body: "not-json" }))).status).toBe(429);
    const fresh = createApp(repository, config, createLogger("error"));
    expect((await fresh.handler(new Request("http://service/v1/shares", { method: "POST", headers: { "content-type": "application/json", "content-length": "11" }, body: "12345678901" }))).status).toBe(413);
    const preflight = await fresh.handler(new Request("http://service/v1/shares", { method: "OPTIONS", headers: { origin: "http://localhost:5173" } }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  test("liveness ignores storage and readiness reports storage state", async () => {
    const repository = new MemoryRepository();
    repository.available = false;
    const app = createApp(repository, testConfig(), createLogger("error"));
    expect((await app.handler(new Request("http://service/health"))).status).toBe(200);
    expect((await app.handler(new Request("http://service/ready"))).status).toBe(503);
    app.beginShutdown();
    expect((await app.handler(new Request("http://service/v1/shares/x"))).status).toBe(503);
  });

  test("ranks retrieved shares by view count and validates popular limits", async () => {
    const repository = new MemoryRepository();
    const app = createApp(repository, testConfig({ POPULAR_DEFAULT_LIMIT: "2", POPULAR_MAX_LIMIT: "2" }), createLogger("error"));
    const board = (name: string) => ({ name, profile: { version: 2, pages: [{ title: "Board", widgets: [] }] } });
    const create = async (name: string) => {
      const response = await app.handler(new Request("http://service/v1/shares", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(board(name)),
      }));
      expect(response.status).toBe(200);
      return await response.json() as { id: string };
    };
    const first = await create("Alpha Board");
    const second = await create("Beta Board");
    await create("Unseen Board");
    await app.handler(new Request(`http://service/v1/shares/${first.id}`));
    await app.handler(new Request(`http://service/v1/shares/${second.id}`));
    await app.handler(new Request(`http://service/v1/shares/${second.id}`));
    const ranked = await app.handler(new Request("http://service/v1/shares/popular?limit=2"));
    expect(ranked.status).toBe(200);
    const alphaBytes = canonicalize(validateShareDocument(board("Alpha Board"))).byteLength;
    const betaBytes = canonicalize(validateShareDocument(board("Beta Board"))).byteLength;
    expect(await ranked.json()).toEqual({
      shares: [
        { id: second.id, name: "Beta Board", slug: "beta-board", path: `/s/beta-board-${second.id}`, views: 2, createdAt: "2026-08-16T12:00:00.000Z", bytes: { raw: betaBytes, compressed: betaBytes } },
        { id: first.id, name: "Alpha Board", slug: "alpha-board", path: `/s/alpha-board-${first.id}`, views: 1, createdAt: "2026-08-16T12:00:00.000Z", bytes: { raw: alphaBytes, compressed: alphaBytes } },
      ],
    });
    const capped = await app.handler(new Request("http://service/v1/shares/popular?limit=1"));
    expect((await capped.json() as { shares: Array<{ id: string }> }).shares.map((share) => share.id)).toEqual([second.id]);
    expect((await app.handler(new Request("http://service/v1/shares/popular?limit=3"))).status).toBe(400);
    expect((await app.handler(new Request("http://service/v1/shares/popular?limit=0"))).status).toBe(400);
  });

  test("rejects a default popular limit above the maximum", () => {
    expect(() => testConfig({ POPULAR_DEFAULT_LIMIT: "10", POPULAR_MAX_LIMIT: "5" })).toThrow("POPULAR_DEFAULT_LIMIT");
  });
});
