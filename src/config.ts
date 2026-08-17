import { z } from "zod";

const positiveInteger = (fallback: number) => z.string().default(String(fallback)).transform((value, context) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    context.addIssue({ code: "custom", message: "must be a positive safe integer" });
    return z.NEVER;
  }
  return number;
});

const booleanValue = (fallback: boolean) => z.string().default(String(fallback)).transform((value, context) => {
  if (value !== "true" && value !== "false") {
    context.addIssue({ code: "custom", message: "must be true or false" });
    return z.NEVER;
  }
  return value === "true";
});

const ENVIRONMENT_KEYS = [
  "PORT", "HOST", "REDIS_URL", "KEY_PREFIX", "FRONTEND_ORIGINS", "MAX_BODY_BYTES",
  "MAX_PROFILE_BYTES", "MAX_COMPRESSED_BYTES", "RATE_LIMIT_CREATE_MAX", "RATE_LIMIT_READ_MAX",
  "RATE_LIMIT_WINDOW_MS", "PROFILE_TTL_SECONDS", "REFRESH_TTL_ON_READ", "REDIS_READY_TIMEOUT_MS",
  "POPULAR_DEFAULT_LIMIT", "POPULAR_MAX_LIMIT", "LOG_LEVEL", "TRUST_PROXY",
] as const;

const schema = z.object({
  PORT: positiveInteger(3000).pipe(z.number().max(65535)),
  HOST: z.string().min(1).default("0.0.0.0"),
  REDIS_URL: z.url(),
  KEY_PREFIX: z.string().min(1).max(128).regex(/^[A-Za-z0-9:_-]+$/).default("deadlock-share:v1"),
  FRONTEND_ORIGINS: z.string().default("http://localhost:5173"),
  MAX_BODY_BYTES: positiveInteger(300000),
  MAX_PROFILE_BYTES: positiveInteger(262144),
  MAX_COMPRESSED_BYTES: positiveInteger(262144),
  RATE_LIMIT_CREATE_MAX: positiveInteger(30),
  RATE_LIMIT_READ_MAX: positiveInteger(240),
  RATE_LIMIT_WINDOW_MS: positiveInteger(60000),
  PROFILE_TTL_SECONDS: z.string().default("").transform((value, context) => {
    if (value === "") return undefined;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) {
      context.addIssue({ code: "custom", message: "must be empty or a positive safe integer" });
      return z.NEVER;
    }
    return number;
  }),
  REFRESH_TTL_ON_READ: booleanValue(false),
  REDIS_READY_TIMEOUT_MS: positiveInteger(1000),
  POPULAR_DEFAULT_LIMIT: positiveInteger(20),
  POPULAR_MAX_LIMIT: positiveInteger(50),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  TRUST_PROXY: booleanValue(false),
}).strict().transform((environment, context) => {
  const origins = environment.FRONTEND_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean);
  if (origins.length === 0 || (origins.includes("*") && origins.length !== 1)) {
    context.addIssue({ code: "custom", path: ["FRONTEND_ORIGINS"], message: "must contain exact origins or only *" });
    return z.NEVER;
  }
  if (origins[0] !== "*") {
    for (const origin of origins) {
      try {
        const url = new URL(origin);
        if (url.origin !== origin || !["http:", "https:"].includes(url.protocol)) throw new Error();
      } catch {
        context.addIssue({ code: "custom", path: ["FRONTEND_ORIGINS"], message: "contains an invalid exact HTTP origin" });
        return z.NEVER;
      }
    }
  }
  if (environment.REFRESH_TTL_ON_READ && environment.PROFILE_TTL_SECONDS === undefined) {
    context.addIssue({ code: "custom", path: ["REFRESH_TTL_ON_READ"], message: "requires PROFILE_TTL_SECONDS" });
    return z.NEVER;
  }
  if (environment.POPULAR_DEFAULT_LIMIT > environment.POPULAR_MAX_LIMIT) {
    context.addIssue({ code: "custom", path: ["POPULAR_DEFAULT_LIMIT"], message: "must be less than or equal to POPULAR_MAX_LIMIT" });
    return z.NEVER;
  }
  return { ...environment, frontendOrigins: origins };
});

export type Config = z.infer<typeof schema>;

export function loadConfig(environment: Record<string, string | undefined> = Bun.env): Config {
  const relevant = Object.fromEntries(ENVIRONMENT_KEYS.flatMap((key) => {
    const value = environment[key];
    return value === undefined ? [] : [[key, value]];
  }));
  const result = schema.safeParse(relevant);
  if (!result.success) {
    const messages = result.error.issues.map((issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`);
    throw new Error(`Invalid configuration: ${messages.join("; ")}`);
  }
  return result.data;
}
