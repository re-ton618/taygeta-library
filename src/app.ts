import { AppError } from "./errors";
import { validateId } from "./identity";
import { validateShareDocument } from "./schema";
import type { Config } from "./config";
import type { Logger } from "./logger";
import type { ShareRepository } from "./repository";

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
};

type SocketAddress = { address: string } | null;
export type SocketResolver = (request: Request) => SocketAddress;

type LimitState = { startedAt: number; count: number };

function requestId(request: Request): string {
  const inbound = request.headers.get("x-request-id");
  if (inbound && /^[A-Za-z0-9._-]{1,64}$/.test(inbound)) return inbound;
  return crypto.randomUUID();
}

async function boundedBody(request: Request, maximum: number): Promise<Uint8Array> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new AppError(400, "INVALID_REQUEST", "Content-Length is invalid");
    if (parsed > maximum) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body is too large");
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maximum) {
      await reader.cancel();
      throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body is too large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function clientIdentity(request: Request, config: Config, socketResolver: SocketResolver): string {
  if (config.TRUST_PROXY) {
    const forwarded = request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim();
    if (forwarded && /^[0-9a-f:.]{2,64}$/i.test(forwarded)) return forwarded;
  }
  return socketResolver(request)?.address ?? "unknown";
}

export function createApp(repository: ShareRepository, config: Config, logger: Logger, socketResolver: SocketResolver = () => null) {
  const createLimits = new Map<string, LimitState>();
  const readLimits = new Map<string, LimitState>();
  let shuttingDown = false;

  function json(data: unknown, status = 200, request?: Request): Response {
    const headers = new Headers(SECURITY_HEADERS);
    const origin = request?.headers.get("origin");
    if (origin && (config.frontendOrigins[0] === "*" || config.frontendOrigins.includes(origin))) {
      headers.set("Access-Control-Allow-Origin", config.frontendOrigins[0] === "*" ? "*" : origin);
      if (config.frontendOrigins[0] !== "*") headers.set("Vary", "Origin");
    }
    return new Response(JSON.stringify(data), { status, headers });
  }

  function enforceLimit(request: Request, limit: number, states: Map<string, LimitState>): void {
    const identity = clientIdentity(request, config, socketResolver);
    const now = Date.now();
    const current = states.get(identity);
    if (!current || now - current.startedAt >= config.RATE_LIMIT_WINDOW_MS) {
      states.set(identity, { startedAt: now, count: 1 });
      return;
    }
    current.count += 1;
    if (current.count > limit) throw new AppError(429, "RATE_LIMITED", "Rate limit exceeded");
  }

  async function handler(request: Request): Promise<Response> {
    const startedAt = performance.now();
    const id = requestId(request);
    const url = new URL(request.url);
    let response: Response;
    try {
      if (shuttingDown && url.pathname !== "/health") throw new AppError(503, "SERVICE_UNAVAILABLE", "Service is shutting down");
      if (request.method === "OPTIONS") {
        const origin = request.headers.get("origin");
        if (!origin || !(config.frontendOrigins[0] === "*" || config.frontendOrigins.includes(origin))) throw new AppError(404, "NOT_FOUND", "Route not found");
        const headers = new Headers(SECURITY_HEADERS);
        headers.set("Access-Control-Allow-Origin", config.frontendOrigins[0] === "*" ? "*" : origin);
        headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        headers.set("Access-Control-Allow-Headers", "Content-Type, X-Request-ID");
        headers.set("Access-Control-Max-Age", "600");
        if (config.frontendOrigins[0] !== "*") headers.set("Vary", "Origin");
        response = new Response(null, { status: 204, headers });
      } else if (url.pathname === "/health" && request.method === "GET") {
        response = json({ status: "ok" }, 200, request);
      } else if (url.pathname === "/ready" && request.method === "GET") {
        try {
          await repository.ping(config.REDIS_READY_TIMEOUT_MS);
          response = json({ status: "ok", redis: "ok" }, 200, request);
        } catch (error) {
          logger.log("error", "redis_readiness_failed", { reason: error instanceof Error ? error.message : "unknown" });
          response = json({ status: "error", redis: "down" }, 503, request);
        }
      } else if (url.pathname === "/v1/shares" && request.method === "POST") {
        enforceLimit(request, config.RATE_LIMIT_CREATE_MAX, createLimits);
        const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (type !== "application/json") throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
        const bytes = await boundedBody(request, config.MAX_BODY_BYTES);
        let body: unknown;
        try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; }
        catch { throw new AppError(400, "INVALID_REQUEST", "Request body must be valid JSON"); }
        const result = await repository.create(validateShareDocument(body));
        response = json({
          id: result.id, name: result.metadata.name, slug: result.metadata.slug,
          path: `/s/${result.metadata.slug}-${result.id}`, created: result.created,
          bytes: { raw: result.metadata.rawBytes, compressed: result.metadata.compressedBytes },
        }, 200, request);
        logger.log("info", "share_created", { id: result.id, outcome: result.created ? "created" : "deduplicated", rawBytes: result.metadata.rawBytes, compressedBytes: result.metadata.compressedBytes });
      } else if (url.pathname === "/v1/shares/popular" && request.method === "GET") {
        enforceLimit(request, config.RATE_LIMIT_READ_MAX, readLimits);
        const rawLimit = url.searchParams.get("limit");
        let limit = config.POPULAR_DEFAULT_LIMIT;
        if (rawLimit !== null) {
          const parsed = Number(rawLimit);
          if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > config.POPULAR_MAX_LIMIT) {
            throw new AppError(400, "INVALID_REQUEST", "limit must be a positive integer within the configured maximum");
          }
          limit = parsed;
        }
        const shares = await repository.popular(limit);
        response = json({
          shares: shares.map((share) => ({
            id: share.id, name: share.metadata.name, slug: share.metadata.slug,
            path: `/s/${share.metadata.slug}-${share.id}`, views: share.views,
            createdAt: share.metadata.createdAt,
            bytes: { raw: share.metadata.rawBytes, compressed: share.metadata.compressedBytes },
          })),
        }, 200, request);
      } else if (url.pathname.startsWith("/v1/shares/") && request.method === "GET") {
        enforceLimit(request, config.RATE_LIMIT_READ_MAX, readLimits);
        const shareId = decodeURIComponent(url.pathname.slice("/v1/shares/".length));
        validateId(shareId);
        const result = await repository.get(shareId);
        if (!result) throw new AppError(404, "NOT_FOUND", "Share not found");
        response = json({
          id: result.id, name: result.metadata.name, slug: result.metadata.slug,
          path: `/s/${result.metadata.slug}-${result.id}`, profile: result.document.profile,
          bytes: { raw: result.metadata.rawBytes, compressed: result.metadata.compressedBytes },
          createdAt: result.metadata.createdAt, views: result.views,
        }, 200, request);
      } else {
        throw new AppError(404, "NOT_FOUND", "Route not found");
      }
    } catch (error) {
      let appError: AppError;
      if (error instanceof AppError) appError = error;
      else {
        logger.log("error", "request_failed", { requestId: id, reason: error instanceof Error ? error.message : "unknown" });
        appError = new AppError(503, "SERVICE_UNAVAILABLE", "Storage service is unavailable");
      }
      const payload: { error: string; message: string; details?: AppError["details"] } = { error: appError.code, message: appError.message };
      if (appError.details) payload.details = appError.details;
      response = json(payload, appError.status, request);
    }
    response.headers.set("X-Request-ID", id);
    logger.log("info", "request", { requestId: id, method: request.method, route: url.pathname, status: response.status, durationMs: Math.round((performance.now() - startedAt) * 100) / 100 });
    return response;
  }

  return { handler, beginShutdown() { shuttingDown = true; } };
}
