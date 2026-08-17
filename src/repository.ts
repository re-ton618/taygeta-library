import Redis from "ioredis";
import { createGunzip, gzipSync } from "node:zlib";
import { AppError } from "./errors";
import { bytesToHex, candidateId, canonicalize, sha256 } from "./identity";
import { generateSlug, validateShareDocument } from "./schema";
import type { Config } from "./config";
import type { Logger } from "./logger";
import type { PopularShare, ShareDocumentV2, ShareMetadata, ViewedShare } from "./types";

const INSERT_SCRIPT = `
local existingHash = redis.call('GET', KEYS[2])
local profileExists = redis.call('EXISTS', KEYS[1])
local metaExists = redis.call('EXISTS', KEYS[3])
if existingHash then
  if profileExists == 0 or metaExists == 0 then return -1 end
  if existingHash == ARGV[1] then return 0 end
  return 2
end
if profileExists == 1 or metaExists == 1 then return -1 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[1])
redis.call('SET', KEYS[3], ARGV[3])
local ttl = tonumber(ARGV[4])
if ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
  redis.call('EXPIRE', KEYS[2], ttl)
  redis.call('EXPIRE', KEYS[3], ttl)
end
return 1
`;

export type CreateResult = {
  id: string;
  document: ShareDocumentV2;
  metadata: ShareMetadata;
  created: boolean;
};

export type ShareRepository = {
  create(document: ShareDocumentV2): Promise<CreateResult>;
  get(id: string): Promise<ViewedShare | null>;
  popular(limit: number): Promise<PopularShare[]>;
  ping(timeoutMs: number): Promise<void>;
  close(): Promise<void>;
};

type HashFunction = (bytes: Uint8Array) => Promise<Uint8Array>;

function recordKeys(prefix: string, id: string): [string, string, string] {
  return [`${prefix}:profile:${id}`, `${prefix}:hash:${id}`, `${prefix}:meta:${id}`];
}

function viewsKey(prefix: string): string {
  return `${prefix}:views`;
}

async function boundedGunzip(compressed: Buffer, maximum: number): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const stream = createGunzip();
  const chunks: Buffer[] = [];
  let total = 0;
  stream.on("data", (chunk: Buffer) => {
    total += chunk.length;
    if (total > maximum) stream.destroy(new AppError(500, "INTERNAL_ERROR", "Stored share is corrupt"));
    else chunks.push(chunk);
  });
  stream.on("error", reject);
  stream.on("end", () => resolve(Buffer.concat(chunks, total)));
  stream.end(compressed);
  return await promise;
}

export function createRedis(config: Config): Redis {
  const redis = new Redis(config.REDIS_URL, {
    connectTimeout: config.REDIS_READY_TIMEOUT_MS,
    commandTimeout: Math.max(config.REDIS_READY_TIMEOUT_MS, 1000),
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });
  redis.on("error", () => {});
  return redis;
}

export function createShareRepository(redis: Redis, config: Config, logger: Logger, hash: HashFunction = sha256): ShareRepository {
  return {
    async create(document) {
      const canonical = canonicalize(document);
      if (canonical.byteLength > config.MAX_PROFILE_BYTES) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Canonical share document is too large");
      const fullHash = await hash(canonical);
      if (fullHash.byteLength !== 32) throw new AppError(500, "INTERNAL_ERROR", "Unable to generate share identity");
      const hashHex = bytesToHex(fullHash);
      const compressed = gzipSync(canonical, { level: 9 });
      if (compressed.byteLength > config.MAX_COMPRESSED_BYTES) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Compressed share document is too large");
      const createdAt = new Date().toISOString();
      const metadata: ShareMetadata = {
        createdAt,
        rawBytes: canonical.byteLength,
        compressedBytes: compressed.byteLength,
        version: 2,
        name: document.name,
        slug: generateSlug(document.name),
      };
      const metadataJson = JSON.stringify(metadata);
      for (let length = 16; length <= 32; length += 1) {
        const id = candidateId(fullHash, length);
        const result = Number(await redis.eval(
          INSERT_SCRIPT, 3, ...recordKeys(config.KEY_PREFIX, id), hashHex, compressed, metadataJson,
          String(config.PROFILE_TTL_SECONDS ?? 0),
        ));
        if (result === 1 || result === 0) return { id, document, metadata, created: result === 1 };
        if (result === -1) throw new AppError(500, "INTERNAL_ERROR", "Stored share is corrupt");
      }
      throw new AppError(500, "INTERNAL_ERROR", "Unable to assign share ID");
    },

    async get(id) {
      const keys = recordKeys(config.KEY_PREFIX, id);
      const transaction = redis.multi().getBuffer(keys[0]).get(keys[1]).get(keys[2]);
      if (config.REFRESH_TTL_ON_READ && config.PROFILE_TTL_SECONDS !== undefined) {
        transaction.expire(keys[0], config.PROFILE_TTL_SECONDS)
          .expire(keys[1], config.PROFILE_TTL_SECONDS)
          .expire(keys[2], config.PROFILE_TTL_SECONDS);
      }
      const results = await transaction.exec();
      if (!results) throw new Error("Redis transaction failed");
      const values = results.slice(0, 3).map(([error, value]) => {
        if (error) throw error;
        return value;
      });
      if (values.every((value) => value === null)) {
        await redis.zrem(viewsKey(config.KEY_PREFIX), id);
        return null;
      }
      if (values.some((value) => value === null)) throw new AppError(500, "INTERNAL_ERROR", "Stored share is corrupt");
      let stored: ViewedShare["document"];
      let metadata: ShareMetadata;
      try {
        const compressed = values[0] as Buffer;
        const hashHex = values[1] as string;
        const parsed = JSON.parse(values[2] as string) as unknown;
        const raw = await boundedGunzip(compressed, config.MAX_PROFILE_BYTES);
        const document = validateShareDocument(JSON.parse(raw.toString("utf8")) as unknown);
        const canonical = canonicalize(document);
        const actualHash = bytesToHex(await hash(canonical));
        if (canonical.byteLength !== raw.byteLength || !Buffer.from(canonical).equals(raw) || actualHash !== hashHex) throw new Error("stored identity mismatch");
        const parsedMetadata = parsed as Partial<ShareMetadata>;
        if (parsedMetadata.version !== 2 || parsedMetadata.name !== document.name || parsedMetadata.slug !== generateSlug(document.name)
          || parsedMetadata.rawBytes !== raw.byteLength || parsedMetadata.compressedBytes !== compressed.byteLength
          || typeof parsedMetadata.createdAt !== "string" || Number.isNaN(Date.parse(parsedMetadata.createdAt))) throw new Error("invalid metadata");
        stored = document;
        metadata = parsedMetadata as ShareMetadata;
      } catch (error) {
        logger.log("error", "corrupt_record", { id, reason: error instanceof Error ? error.message : "unknown" });
        throw new AppError(500, "INTERNAL_ERROR", "Stored share is corrupt", undefined, error);
      }
      const views = Number(await redis.zincrby(viewsKey(config.KEY_PREFIX), 1, id));
      if (!Number.isSafeInteger(views) || views < 1) throw new AppError(500, "INTERNAL_ERROR", "Unable to record share view");
      return { id, document: stored, metadata, views };
    },

    async popular(limit) {
      const ranking = viewsKey(config.KEY_PREFIX);
      const collected: PopularShare[] = [];
      let cursor = 0;
      while (collected.length < limit) {
        const needed = limit - collected.length;
        const batch = await redis.zrevrange(ranking, cursor, cursor + needed - 1, "WITHSCORES");
        if (batch.length === 0) break;
        const entries: Array<{ id: string; views: number }> = [];
        for (let index = 0; index < batch.length; index += 2) {
          entries.push({ id: batch[index]!, views: Number(batch[index + 1]) });
        }
        const pipeline = redis.pipeline();
        for (const entry of entries) {
          const keys = recordKeys(config.KEY_PREFIX, entry.id);
          pipeline.exists(keys[0]);
          pipeline.exists(keys[1]);
          pipeline.get(keys[2]);
        }
        const rows = await pipeline.exec();
        if (!rows) throw new Error("Redis pipeline failed");
        const stale: string[] = [];
        let kept = 0;
        entries.forEach((entry, index) => {
          const profileRow = rows[index * 3];
          const hashRow = rows[index * 3 + 1];
          const metaRow = rows[index * 3 + 2];
          if (!profileRow || !hashRow || !metaRow) throw new Error("Redis pipeline failed");
          if (profileRow[0]) throw profileRow[0];
          if (hashRow[0]) throw hashRow[0];
          if (metaRow[0]) throw metaRow[0];
          const raw = metaRow[1];
          if (profileRow[1] !== 1 || hashRow[1] !== 1 || typeof raw !== "string") {
            stale.push(entry.id);
            return;
          }
          try {
            const metadata = JSON.parse(raw) as Partial<ShareMetadata>;
            if (metadata.version !== 2 || typeof metadata.name !== "string" || metadata.slug !== generateSlug(metadata.name)
              || typeof metadata.rawBytes !== "number" || typeof metadata.compressedBytes !== "number"
              || typeof metadata.createdAt !== "string" || Number.isNaN(Date.parse(metadata.createdAt))
              || !Number.isSafeInteger(entry.views) || entry.views < 1) {
              stale.push(entry.id);
              return;
            }
            collected.push({ id: entry.id, metadata: metadata as ShareMetadata, views: entry.views });
            kept += 1;
          } catch {
            stale.push(entry.id);
          }
        });
        if (stale.length > 0) await redis.zrem(ranking, ...stale);
        if (kept === 0 && stale.length === 0) break;
        cursor += kept;
      }
      return collected.slice(0, limit);
    },

    async ping(timeoutMs) {
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(() => timeout.reject(new Error("Redis readiness timeout")), timeoutMs);
      try {
        await Promise.race([redis.ping(), timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    },

    async close() {
      if (redis.status === "ready") await redis.quit();
      else redis.disconnect();
    },
  };
}
