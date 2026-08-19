import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { loadConfig, type Config } from "../src/config";
import { AppError } from "../src/errors";
import { candidateId, canonicalize, sha256, validateId } from "../src/identity";
import { createLogger } from "../src/logger";
import type { CreateResult, ShareRepository } from "../src/repository";
import { generateSlug, validateShareDocument } from "../src/schema";
import type { HeroWinrateOverTimeWidget, PopularShare, ShareDocumentV3, StoredShare, TotalMatchesOverTimeWidget, ViewedShare } from "../src/types";

const REPORTED_FIXTURE: ShareDocumentV3 = {
  name: "test",
  profile: {
    version: 3,
    pages: [
      {
        title: "Tab 1",
        widgets: [{
          id: "hero-winrate-over-time-9e5fab15-8f0c-4a08-b9f7-a7082b862a4f",
          x: 0,
          y: 0,
          w: 2,
          h: 19,
          type: "hero-winrate-over-time",
          settings: { heroIds: [1, 3, 4, 7, 6], minUnixTimestamp: 1768780800, minAverageBadge: 61, maxAverageBadge: 116 },
        }],
      },
      {
        title: "Tab 3",
        widgets: [{
          id: "hero-popularity-16272890-0269-438e-b8dc-8735744eb3a6",
          x: 0,
          y: 0,
          w: 1,
          h: 17,
          type: "hero-popularity",
        }],
      },
    ],
  },
};

const validInput = {
  name: " Hero   Stats ",
  profile: {
    version: 3,
    pages: [{ title: " NA Picks ", widgets: [{ id: "hero-1", type: "hero-popularity", x: 0, y: 0, w: 1, h: 13 }] }],
  },
} as const;

const chartWidget = REPORTED_FIXTURE.profile.pages[0]?.widgets[0] as HeroWinrateOverTimeWidget;

const gameStatsWidget: TotalMatchesOverTimeWidget = {
  id: "total-matches-over-time-13ba13ae-3e0c-4333-825a-eefbc4fd44fc",
  type: "total-matches-over-time",
  x: 0,
  y: 19,
  w: 3,
  h: 18,
  settings: {
    metrics: ["total_matches", "avg_kills"],
    minUnixTimestamp: 1785430800,
    minAverageBadge: 0,
    maxAverageBadge: 116,
  },
};

function documentWithWidget(widget: unknown): unknown {
  return { name: "Chart", profile: { version: 3, pages: [{ title: "Chart", widgets: [widget] }] } };
}

function chartDocument(settings: unknown): unknown {
  return documentWithWidget({
    id: chartWidget.id,
    type: chartWidget.type,
    x: chartWidget.x,
    y: chartWidget.y,
    w: chartWidget.w,
    h: chartWidget.h,
    settings,
  });
}

function invalidVersionThreeDocuments(): Array<[string, unknown]> {
  const settings = chartWidget.settings;
  return [
    ["version 2", { ...validInput, profile: { ...validInput.profile, version: 2 } }],
    ["missing chart settings", documentWithWidget({ id: chartWidget.id, type: chartWidget.type, x: 0, y: 0, w: 2, h: 19 })],
    ["unknown chart settings field", chartDocument({ ...settings, unknown: true })],
    ["empty hero IDs", chartDocument({ ...settings, heroIds: [] })],
    ["duplicate hero IDs", chartDocument({ ...settings, heroIds: [1, 1] })],
    ["over eight hero IDs", chartDocument({ ...settings, heroIds: [1, 2, 3, 4, 6, 7, 8, 10, 11] })],
    ["fractional hero ID", chartDocument({ ...settings, heroIds: [1.5] })],
    ["unknown hero ID", chartDocument({ ...settings, heroIds: [5] })],
    ["zero timestamp", chartDocument({ ...settings, minUnixTimestamp: 0 })],
    ["negative timestamp", chartDocument({ ...settings, minUnixTimestamp: -1 })],
    ["fractional timestamp", chartDocument({ ...settings, minUnixTimestamp: 1.5 })],
    ["unsafe timestamp", chartDocument({ ...settings, minUnixTimestamp: Number.MAX_SAFE_INTEGER + 1 })],
    ["fractional badge", chartDocument({ ...settings, minAverageBadge: 0.5 })],
    ["unsafe badge", chartDocument({ ...settings, maxAverageBadge: Number.MAX_SAFE_INTEGER + 1 })],
    ["negative badge", chartDocument({ ...settings, minAverageBadge: -1 })],
    ["badge over 116", chartDocument({ ...settings, maxAverageBadge: 117 })],
    ["reversed badge range", chartDocument({ ...settings, minAverageBadge: 100, maxAverageBadge: 99 })],
    ["settings on geometry-only widget", documentWithWidget({ ...validInput.profile.pages[0].widgets[0], settings })],
    ["unknown widget type", documentWithWidget({ ...validInput.profile.pages[0].widgets[0], type: "unknown" })],
  ];
}

function invalidGameStatsDocuments(): Array<[string, unknown]> {
  const settings = gameStatsWidget.settings;
  return [
    ["missing game-stats settings", documentWithWidget({ id: gameStatsWidget.id, type: gameStatsWidget.type, x: 0, y: 0, w: 3, h: 18 })],
    ["unknown game-stats settings field", documentWithWidget({ ...gameStatsWidget, settings: { ...settings, unknown: true } })],
    ["empty metrics", documentWithWidget({ ...gameStatsWidget, settings: { ...settings, metrics: [] } })],
    ["duplicate metrics", documentWithWidget({ ...gameStatsWidget, settings: { ...settings, metrics: ["total_matches", "total_matches"] } })],
    ["over eight metrics", documentWithWidget({ ...gameStatsWidget, settings: { ...settings, metrics: ["total_matches", "total_players", "team0_wins", "team1_wins", "avg_duration_s", "avg_kills", "avg_deaths", "avg_assists", "avg_kd_ratio"] } })],
    ["unknown metric", documentWithWidget({ ...gameStatsWidget, settings: { ...settings, metrics: ["unknown_metric"] } })],
    ["game-stats zero timestamp", documentWithWidget({ ...gameStatsWidget, settings: { ...settings, minUnixTimestamp: 0 } })],
    ["game-stats reversed badge range", documentWithWidget({ ...gameStatsWidget, settings: { ...settings, minAverageBadge: 100, maxAverageBadge: 99 } })],
  ];
}

function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({ REDIS_URL: "redis://localhost:6379", ...overrides });
}

class MemoryRepository implements ShareRepository {
  public gets = 0;
  public available = true;
  readonly records = new Map<string, StoredShare>();
  readonly views = new Map<string, number>();

  async create(document: ShareDocumentV3): Promise<CreateResult> {
    const rawBytes = canonicalize(document).byteLength;
    const id = candidateId(await sha256(canonicalize(document)), 16);
    const existing = this.records.get(id);
    if (existing) return { ...existing, created: false };
    const metadata = { createdAt: "2026-08-16T12:00:00.000Z", rawBytes, compressedBytes: rawBytes, version: 3 as const, name: document.name, slug: generateSlug(document.name) };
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
  test("parses the exact reported version 3 fixture", () => {
    expect(validateShareDocument(REPORTED_FIXTURE)).toEqual(REPORTED_FIXTURE);
  });

  test("normalizes valid documents without coercing fields", () => {
    const document = validateShareDocument(validInput);
    expect(document.name).toBe("Hero Stats");
    expect(document.profile.pages[0]?.title).toBe("NA Picks");
    expect(() => validateShareDocument({ ...validInput, extra: true })).toThrow(AppError);
    expect(() => validateShareDocument({ ...validInput, profile: { ...validInput.profile, version: "3" } })).toThrow(AppError);
  });

  test("rejects version 2 and every malformed chart contract", () => {
    for (const [name, input] of invalidVersionThreeDocuments()) {
      expect(() => validateShareDocument(input), name).toThrow(AppError);
    }
  });

  test("accepts the strict game-stats chart contract", () => {
    const document = documentWithWidget(gameStatsWidget);
    expect(validateShareDocument(document)).toEqual(document as ShareDocumentV3);
    for (const [name, input] of invalidGameStatsDocuments()) {
      expect(() => validateShareDocument(input), name).toThrow(AppError);
    }
  });

  test("rejects duplicate IDs, unknown widget fields, and invalid geometry", () => {
    const widget = validInput.profile.pages[0].widgets[0];
    expect(() => validateShareDocument({ name: "x", profile: { version: 3, pages: [{ title: "x", widgets: [widget, widget] }] } })).toThrow(AppError);
    expect(() => validateShareDocument({ name: "x", profile: { version: 3, pages: [{ title: "x", widgets: [{ ...widget, surprise: true }] }] } })).toThrow(AppError);
    for (const x of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, 10001]) {
      expect(() => validateShareDocument({ name: "x", profile: { version: 3, pages: [{ title: "x", widgets: [{ ...widget, x }] }] } })).toThrow(AppError);
    }
  });

  test("enforces Unicode code point limits and collection boundaries", () => {
    expect(() => validateShareDocument({ ...validInput, name: "😀".repeat(81) })).toThrow(AppError);
    expect(() => validateShareDocument({ name: "x", profile: { version: 3, pages: [] } })).toThrow(AppError);
    expect(validateShareDocument({ name: "x", profile: { version: 3, pages: [{ title: "x", widgets: [] }] } })).toBeDefined();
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
  test("creates, deduplicates, and retrieves the exact reported version 3 fixture", async () => {
    const repository = new MemoryRepository();
    const app = createApp(repository, testConfig(), createLogger("error"));
    const createRequest = (input: unknown = REPORTED_FIXTURE) => new Request("http://service/v1/shares", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:5173" },
      body: JSON.stringify(input),
    });
    const first = await app.handler(createRequest());
    const firstBody = await first.json() as { id: string; created: boolean; path: string };
    expect(first.status).toBe(200);
    expect(firstBody.created).toBe(true);
    expect(firstBody.path).toBe(`/s/test-${firstBody.id}`);

    const repeated = await app.handler(createRequest());
    const repeatedBody = await repeated.json() as { id: string; created: boolean };
    expect(repeated.status).toBe(200);
    expect(repeatedBody).toMatchObject({ id: firstBody.id, created: false });

    const retrieved = await app.handler(new Request(`http://service/v1/shares/${firstBody.id}`));
    expect(retrieved.status).toBe(200);
    const retrievedBody = await retrieved.json() as { name: string; profile: unknown; views: number };
    expect(retrievedBody.name).toBe("test");
    expect(retrievedBody.profile).toEqual(REPORTED_FIXTURE.profile);
    expect(retrievedBody.views).toBe(1);

    const changed = structuredClone(REPORTED_FIXTURE);
    const changedChart = changed.profile.pages[0]?.widgets[0];
    if (changedChart?.type !== "hero-winrate-over-time") throw new Error("reported fixture chart is missing");
    changedChart.settings.minAverageBadge = 60;
    const changedResponse = await app.handler(createRequest(changed));
    expect(changedResponse.status).toBe(200);
    expect((await changedResponse.json() as { id: string }).id).not.toBe(firstBody.id);
  });

  test("stores and retrieves a strict popular-layouts widget", async () => {
    const repository = new MemoryRepository();
    const app = createApp(repository, testConfig(), createLogger("error"));
    const input = { name: "Layouts", profile: { version: 3, pages: [{ title: "Builds", widgets: [{ id: "layouts-1", type: "popular-layouts", x: 2, y: 4, w: 3, h: 8 }] }] } };
    const created = await app.handler(new Request("http://service/v1/shares", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }));
    expect(created.status).toBe(200);
    const { id } = await created.json() as { id: string };
    const retrieved = await app.handler(new Request(`http://service/v1/shares/${id}`));
    expect(retrieved.status).toBe(200);
    expect((await retrieved.json() as { profile: unknown }).profile).toEqual(input.profile);
  });

  test("stores and retrieves a strict game-stats chart widget", async () => {
    const repository = new MemoryRepository();
    const app = createApp(repository, testConfig(), createLogger("error"));
    const input = documentWithWidget(gameStatsWidget);
    const created = await app.handler(new Request("http://service/v1/shares", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }));
    expect(created.status).toBe(200);
    const { id } = await created.json() as { id: string };
    const retrieved = await app.handler(new Request(`http://service/v1/shares/${id}`));
    expect(retrieved.status).toBe(200);
    expect((await retrieved.json() as { profile: unknown }).profile).toEqual((input as ShareDocumentV3).profile);
  });

  test("returns the stable invalid-document response for malformed version 3 contracts", async () => {
    const repository = new MemoryRepository();
    const app = createApp(repository, testConfig({ RATE_LIMIT_CREATE_MAX: "100" }), createLogger("error"));
    for (const [name, input] of invalidVersionThreeDocuments()) {
      const response = await app.handler(new Request("http://service/v1/shares", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }));
      expect(response.status, name).toBe(400);
      expect(await response.json(), name).toMatchObject({ error: "INVALID_REQUEST", message: "Share document is invalid" });
    }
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
    const board = (name: string) => ({ name, profile: { version: 3, pages: [{ title: "Board", widgets: [] }] } });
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
